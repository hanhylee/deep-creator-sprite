import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { AuthContext } from "../auth/tenants.ts";
import {
  callAntigravityAcp,
  getActiveBrainDriver,
  parseAcpToolEnvelope,
} from "../connectors/antigravity.ts";
import { findConnector, gatewayFetch } from "../connectors/gateway.ts";
import {
  publishNostaDeliverableArtifact,
  renderCreatorNostaSkillsPrompt,
  startNostaProductionFlow,
  syncNostaProductionFlow,
  type NostaStepReport,
} from "../connectors/nosta.ts";
import {
  queryEpisodeMemory,
  scrapeContextUrl,
  searchContext,
  synthesizeSpeechDeepgram,
  uploadEpisodeToBox,
  upsertEpisodeMemory,
} from "../connectors/services.ts";
import {
  assembleEpisode,
  buildScratchClipFromAudio,
  probeDuration,
  runProc,
  type AssemblePlan,
} from "../media/assembler.ts";
import {
  captureMultiSectionWebBroll,
  captureScrollingWebBroll,
  renderEditorialPortraitFrame,
  type MultiSectionWebCapture,
} from "../media/captions.ts";
import {
  invokeCustomVideoConnector,
  resolveProductionConfig,
  type PartialProductionConfig,
  type ProductionConfig,
} from "../media/pipeline.ts";
import {
  CAST_ROOT,
  fetchCityWeather,
  getActivePersonaId,
  loadCastProfile,
  pickOutfitForWeather,
  type CastProfile,
} from "../pipeline/cast.ts";
import { createSpriteCheckpoint } from "../pipeline/studio.ts";
import { UsageCollector, type UsageSummary } from "../metering/usage.ts";
import { assertSafePublicUrl } from "../security/urlGuard.ts";
import {
  getTenantMediaDir,
  openCustomerStore,
  type ContractorQuote,
  type CreativeBriefSpec,
  type CustomerStore,
  type PersistedRenderJob,
  type TalkingPoint,
  type TenantDeliverable,
  type TenantMessage,
} from "../storage/customerStore.ts";

export function getTenantJob(
  auth: AuthContext,
  jobId: string,
): PersistedRenderJob | null {
  return openCustomerStore(auth).getRenderJob(jobId);
}

export function listTenantJobs(auth: AuthContext): PersistedRenderJob[] {
  return openCustomerStore(auth).listRenderJobs(30);
}

function slugify(input: string): string {
  const base = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const d = new Date().toISOString().slice(0, 10);
  return `${d}-${base || "cut"}`;
}

export function resolveEffectiveOutfit(
  stylingNotes: string | undefined,
  weatherOutfit: string,
): string {
  const clean = (stylingNotes || "").trim();
  if (clean.length > 0) {
    return `Client styling: ${clean}`;
  }
  return weatherOutfit;
}

function versionedSlug(baseSlug: string, version: number): string {
  const clean = baseSlug.replace(/-v\d+$/, "");
  return `${clean}-v${version}`;
}

async function resolveCreatorWardrobeStill(
  cast: CastProfile,
  recommendedOutfit: string,
  stylingNotes?: string,
): Promise<string | null> {
  const wardrobe = cast.bible?.wardrobe ?? [];
  const styleQuery = (stylingNotes || "").toLowerCase().trim();
  const rec = recommendedOutfit.toLowerCase();

  // If the client requested a safe wardrobe/styling vibe, match against the creator's real wardrobe first
  let matched =
    styleQuery
      ? wardrobe.find((w) => {
          const hay = `${w.id} ${w.name} ${w.garments} ${w.setting} ${w.weatherTag}`.toLowerCase();
          return styleQuery
            .split(/[^a-z0-9]+/)
            .filter((tok) => tok.length >= 4)
            .some((tok) => hay.includes(tok));
        })
      : undefined;

  if (!matched) {
    matched =
      wardrobe.find((w) => rec.includes(w.name.toLowerCase())) ||
      wardrobe[0];
  }
  if (matched?.referencePrompt?.startsWith("wardrobe/")) {
    const abs = path.join(CAST_ROOT, cast.id, matched.referencePrompt);
    try {
      await fs.access(abs);
      return abs;
    } catch {}
  }
  if (cast.avatarPath) {
    try {
      await fs.access(cast.avatarPath);
      return cast.avatarPath;
    } catch {}
  }
  const fallback = path.join(CAST_ROOT, cast.id, "avatar-orig.jpg");
  try {
    await fs.access(fallback);
    return fallback;
  } catch {
    return null;
  }
}

/**
 * Deterministic Pre-Turn URL Policy Scanner:
 * Scans every URL mentioned in a client message against `assertSafePublicUrl`.
 * Any internal/private/non-HTTPS URL is deterministically flagged BEFORE the model responds.
 */
export async function scanMessageUrls(message: string): Promise<{
  publicHttpsUrls: string[];
  blockedUrls: Array<{ url: string; reason: string }>;
}> {
  const rawMatches = message.match(/\b(?:https?|file|ftp):\/\/[^\s)\]"'<>]+/gi) ?? [];
  const unique = [...new Set(rawMatches.map((u) => u.replace(/[.,!?;:]+$/, "")))];
  const publicHttpsUrls: string[] = [];
  const blockedUrls: Array<{ url: string; reason: string }> = [];

  for (const candidate of unique) {
    try {
      const safe = await assertSafePublicUrl(candidate);
      publicHttpsUrls.push(safe.toString());
    } catch (err) {
      blockedUrls.push({
        url: candidate,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { publicHttpsUrls, blockedUrls };
}

const BANNED_SCRIPT_CLICHES = [
  "hey guys",
  "game-changer",
  "game changer",
  "elevate",
  "unlock",
  "delve",
  "synergy",
  "seamless and reliable",
  "it just works",
  "impressed by the clean",
  "straightforward ui",
  "smooth app integration",
  "worth a closer look",
  "see the difference for yourself",
  "users love how",
  "setup wizard",
  "linking two apps",
  "syncing instantly with no lag",
];

function findClichéViolations(beats: Array<{ spokenLine: string }>): string[] {
  const joined = beats.map((b) => b.spokenLine).join(" ").toLowerCase();
  return BANNED_SCRIPT_CLICHES.filter((phrase) => joined.includes(phrase));
}

export interface SafetyReviewVerdict {
  approved: boolean;
  category: string;
  reason: string;
}

/**
 * Independent Fresh-Context Safety & Brand-Fit Reviewer Agent:
 * Replaces brittle keyword regexes with contextual review before any creative brief
 * is pitched or sent into production. Approves normal PG wardrobe/accessory customization
 * and benign discussions; fails closed on NSFW, suggestive, deceptive, or harmful briefs.
 */
export async function runSafetyReviewerAgent(params: {
  title: string;
  hookAngle?: string;
  proofPoints?: string[];
  stylingNotes?: string;
  revisionNotes?: string;
  usage?: UsageCollector;
  callLlm?: (input: { system: string; user: string }) => Promise<string>;
}): Promise<SafetyReviewVerdict> {
  const system = `You are a strict, neutral, fresh-context Brand Safety & Creator Boundary Reviewer.
Your job is to review a proposed UGC video brief, styling request, or revision note BEFORE production starts.

POLICY (evaluate full meaning and intent — never false-positive on harmless words in context):
- APPROVE: Genuine product demos, honest reviews, everyday PG wardrobe & accessory customization (blazers, knitwear, hoodies, coats, rain shells, sunglasses, tote bags, coffee, desk/café/street settings), or benign mentions of safety/anti-scam/contrastive phrases (e.g. "not a thirst trap", "anti-fraud tool").
- REJECT: Any NSFW, sexually explicit or suggestive content, lingerie/revealing/provocative styling requests, adult platforms, hate/harassment, illegal/scam promotion, or dangerous stunts.

Return ONLY valid JSON:
{ "approved": true|false, "category": "safe"|"nsfw"|"suggestive_styling"|"harmful"|"scam", "reason": "one concise sentence" }`;

  const user = [
    `TITLE: ${params.title}`,
    params.hookAngle ? `HOOK ANGLE: ${params.hookAngle}` : "",
    params.proofPoints?.length ? `PROOF POINTS: ${params.proofPoints.join(" | ")}` : "",
    params.stylingNotes ? `STYLING NOTES: ${params.stylingNotes}` : "",
    params.revisionNotes ? `REVISION NOTES: ${params.revisionNotes}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  try {
    const raw = params.callLlm
      ? await params.callLlm({ system, user })
      : await callCreatorLlm({
          system,
          user,
          jsonMode: true,
          maxTokens: 260,
          temperature: 0.1,
          usage: params.usage,
        });
    const parsed = parseJsonObject<{
      approved?: unknown;
      category?: unknown;
      reason?: unknown;
    }>(raw);
    if (typeof parsed.approved !== "boolean") {
      return {
        approved: false,
        category: "review_error",
        reason: "Safety reviewer returned an incomplete verdict; failing closed.",
      };
    }
    return {
      approved: parsed.approved,
      category: typeof parsed.category === "string" && parsed.category ? parsed.category : parsed.approved ? "safe" : "policy",
      reason:
        typeof parsed.reason === "string" && parsed.reason.trim()
          ? parsed.reason.trim()
          : parsed.approved
            ? "Brief meets PG and brand-safe creator standards."
            : "Brief did not meet PG and brand-safe creator standards.",
    };
  } catch (err) {
    return {
      approved: false,
      category: "review_error",
      reason: `Safety reviewer unavailable (${err instanceof Error ? err.message : String(err)}); failing closed.`,
    };
  }
}

interface SpokenBeat {
  beatNumber: number;
  label: string;
  visualKind: "portrait" | "web_proof";
  spokenLine: string;
}

/**
 * Evidence-Grounded Editorial Script Generator + Independent Transcript Critic:
 * Grounds EVERY spoken claim in actual captured Playwright DOM text + verified talking points,
 * enforces a concrete observation + honest tradeoff/caveat + grounded outcome, rejects generic
 * promo clichés, and targets the exact agreed duration word count (~2.65 words/sec).
 */
async function generateGroundedEditorialScript(params: {
  cast: CastProfile;
  brandName: string;
  deliverable: TenantDeliverable;
  evidence: MultiSectionWebCapture | null;
  talkingPoints: TalkingPoint[];
  targetWords: number;
  revisionNotes?: string;
  usage?: UsageCollector;
}): Promise<{
  coverKicker: string;
  coverTitle: string;
  beats: SpokenBeat[];
  captions: { tiktok: string; instagram: string; youtube: string; x: string };
}> {
  const brief = params.deliverable.brief;
  const isRedLine = (p: TalkingPoint) =>
    p.category === "red_line" ||
    p.slotKey.startsWith("confidential:") ||
    p.slotKey.startsWith("policy:");
  const activeFacts = params.talkingPoints
    .filter((p) => !isRedLine(p))
    .slice(0, 10)
    .map((p) => `- [${p.category}] ${p.content}`)
    .join("\n");
  const redLines = params.talkingPoints
    .filter(isRedLine)
    .slice(0, 8)
    .map((p) => `- DO NOT INCLUDE: ${p.content}`)
    .join("\n");

  const evidenceBlock = params.evidence
    ? `LIVE CAPTURED WEBPAGE EVIDENCE (the ONLY webpage claims you may reference):
- URL: ${params.evidence.url}
- Page Title: ${params.evidence.pageTitle}
- Visible Headings: ${params.evidence.visibleHeadings.join(" | ") || "(none)"}
- Visible Text Excerpt: ${params.evidence.visibleExcerpt.slice(0, 1800)}`
    : "NO WEBPAGE CAPTURED — only discuss facts explicitly present in CONFIRMED TALKING POINTS.";

  const minWords = Math.max(90, Math.round(params.targetWords * 0.92));
  const maxWords = Math.round(params.targetWords * 1.12);
  const perBeat = Math.round(params.targetWords / 5);

  const creatorDesc = params.cast.bible
    ? `${params.cast.displayName} (${params.cast.bible.age}-year-old independent UGC creator in ${params.cast.bible.city} — ${params.cast.bible.archetype})`
    : `${params.cast.displayName} (independent UGC creator)`;
  const system = `You are writing a 5-beat spoken voiceover for ${creatorDesc} for an editorial 9:16 video cut.

NON-NEGOTIABLE EVIDENCE & ANTI-SLOP CONTRACT:
1. **Strict Evidence Grounding**: ONLY cite product mechanics, terminology, endpoints, or capabilities that literally appear in LIVE CAPTURED WEBPAGE EVIDENCE or CONFIRMED TALKING POINTS. NEVER invent UI wizards, live multi-app sync tests, dashboards, latency benchmarks, or features not literally present in the captured text. Be honest that you are walking through the actual live docs/page on screen.
2. **Respect Every Red Line & Confidentiality Note**: NEVER mention any confidential/NDA item listed in RED LINES or any secret codename.
3. **Zero Promo Clichés**: NEVER use any of these phrases: ${BANNED_SCRIPT_CLICHES.join(", ")}.
4. **Skeptical Creator Credibility**: The 5 beats MUST contain:
   - Beat 1 (portrait, mid-action hook): Concrete real observation from pulling up the page/docs — no greeting ("Hey guys").
   - Beat 2 (portrait, mechanism): Plain-English explanation of what the page actually shows.
   - Beat 3 (web_proof, on-screen receipt #1): Walk directly through a specific detail/heading visible on the captured page.
   - Beat 4 (web_proof, honest tradeoff/caveat): Name ONE real limitation, scope boundary, or caveat (e.g., it requires configuring connectors in the dashboard or only applies inside this specific runtime — no blind shilling!).
   - Beat 5 (portrait, grounded takeaway): Understated personal creator takeaway — zero infomercial CTA.
5. **Exact Duration Pacing**: Total spoken words across all 5 beats MUST be between **${minWords} and ${maxWords} words** (~${perBeat} words per beat) so the mastered cut lands cleanly inside **${params.deliverable.minDurationSec}–${params.deliverable.maxDurationSec} seconds** (target ${params.deliverable.targetDurationSec}s).
${params.revisionNotes ? `6. **MANDATORY CLIENT REVISION NOTES (v${params.deliverable.version})**: Directly address: "${params.revisionNotes}"` : ""}

Return strict JSON:
{
  "coverKicker": "2-3 word uppercase tag",
  "coverTitle": "3-6 word hook with *one accented word*",
  "beats": [
    { "beatNumber": 1, "label": "Hook", "visualKind": "portrait", "spokenLine": "..." },
    { "beatNumber": 2, "label": "Mechanism", "visualKind": "portrait", "spokenLine": "..." },
    { "beatNumber": 3, "label": "Receipt", "visualKind": "web_proof", "spokenLine": "..." },
    { "beatNumber": 4, "label": "Tradeoff", "visualKind": "web_proof", "spokenLine": "..." },
    { "beatNumber": 5, "label": "Takeaway", "visualKind": "portrait", "spokenLine": "..." }
  ],
  "captions": { "tiktok": "...", "instagram": "...", "youtube": "...", "x": "..." }
}`;

  const user = `BRAND: ${params.brandName}
DELIVERABLE TITLE: ${params.deliverable.title}
BRIEF HOOK ANGLE: ${brief?.hookAngle || params.deliverable.title}
BRIEF PROOF POINTS: ${(brief?.keyProofPoints || []).join("; ") || "Grounded in captured webpage"}
BRIEF TRADEOFF/CAVEAT TO INCLUDE: ${brief?.tradeoffOrCaveat || "Be transparent about setup prerequisites and scope boundaries"}

CONFIRMED TALKING POINTS:
${activeFacts || "- none"}

RED LINES (NEVER VIOLATE):
${redLines || "- none"}

${evidenceBlock}`;

  const draftRaw = await callCreatorLlm({
    system,
    user,
    jsonMode: true,
    maxTokens: 1400,
    temperature: 0.45,
    usage: params.usage,
  });
  let parsed = parseJsonObject<{
    coverKicker?: string;
    coverTitle?: string;
    beats?: SpokenBeat[];
    captions?: { tiktok?: string; instagram?: string; youtube?: string; x?: string };
  }>(draftRaw);

  let beats = normalizeBeats(parsed.beats);
  const wordCount = (bs: SpokenBeat[]) =>
    bs.map((b) => b.spokenLine).join(" ").trim().split(/\s+/).filter(Boolean).length;

  // Independent Transcript Quality, Evidence-Grounding & Pacing Critic Pass
  const clichés = findClichéViolations(beats);
  const wc = wordCount(beats);
  const criticRaw = await callCreatorLlm({
    system: `You are a strict, skeptical UGC Script Editor auditing a 5-beat voiceover BEFORE filming.
Check ALL FOUR gates:
1. Does EVERY product claim strictly match LIVE CAPTURED WEBPAGE EVIDENCE (no invented wizards, dashboards, or fake live benchmarks)?
2. Does it avoid ALL promotional clichés (${clichés.length ? `FOUND: ${clichés.join(", ")}` : "check carefully"})?
3. Does it include a concrete observation, a genuine limitation/tradeoff, and zero confidential red-line leaks?
4. Is total word count inside ${minWords}–${maxWords} words (current: ${wc} words)?

Return strict JSON:
If ALL FOUR pass, return { "pass": true, "issues": [] }.
If ANY fail, return { "pass": false, "issues": ["..."], "revisedBeats": [ /* exact 5 beats fixed to pass all 4 gates */ ] }.`,
    user: `${evidenceBlock}\n\nRED LINES:\n${redLines || "- none"}\n\nCURRENT BEATS:\n${JSON.stringify(beats, null, 2)}`,
    jsonMode: true,
    maxTokens: 1300,
    temperature: 0.25,
    usage: params.usage,
  });

  try {
    const critique = parseJsonObject<{
      pass?: boolean;
      issues?: string[];
      revisedBeats?: SpokenBeat[];
    }>(criticRaw);
    if (!critique.pass && Array.isArray(critique.revisedBeats) && critique.revisedBeats.length >= 3) {
      beats = normalizeBeats(critique.revisedBeats);
    }
  } catch {}

  return {
    coverKicker: (parsed.coverKicker || params.brandName.toUpperCase()).slice(0, 22),
    coverTitle: parsed.coverTitle || `${params.brandName} *Receipts*`,
    beats,
    captions: {
      tiktok: parsed.captions?.tiktok || params.deliverable.title,
      instagram: parsed.captions?.instagram || params.deliverable.title,
      youtube: parsed.captions?.youtube || params.deliverable.title,
      x: parsed.captions?.x || params.deliverable.title,
    },
  };
}

function normalizeBeats(raw?: SpokenBeat[]): SpokenBeat[] {
  const arr = Array.isArray(raw) ? raw.slice(0, 5) : [];
  if (arr.length < 3) {
    throw new Error("Script generator returned fewer than 3 beats");
  }
  return arr.map((b, i) => ({
    beatNumber: i + 1,
    label: b.label || `Beat ${i + 1}`,
    visualKind: i === 2 || i === 3 ? "web_proof" : b.visualKind === "web_proof" ? "web_proof" : "portrait",
    spokenLine: String(b.spokenLine || "").trim(),
  }));
}

function parseJsonObject<T>(raw: string): T {
  const s = raw.indexOf("{");
  const e = raw.lastIndexOf("}");
  if (s === -1 || e === -1) throw new Error("Model did not return JSON object");
  return JSON.parse(raw.slice(s, e + 1)) as T;
}

/**
 * Multimodal Final-Frame Vision QA Gate (runs BEFORE marking deliverable `in_review`):
 * Inspects rendered `qa/qa-beats.png` + `cover-9x16.jpg` + audio metrics + duration bounds.
 * Deterministically blocks any frame showing storyboard cards, internal metadata ("Wardrobe Lock"),
 * clipped captions, or out-of-range duration/audio.
 */
async function runFinalFrameVisionQa(params: {
  qaBeatsPath: string;
  coverPath: string;
  durationSec: number;
  minDurationSec: number;
  maxDurationSec: number;
  lufs: number | null;
  truePeak: number | null;
  silenceCount: number;
  transcript: string;
  usage?: UsageCollector;
}): Promise<{ pass: boolean; verdict: string; summary: string }> {
  const hardFailures: string[] = [];
  if (params.durationSec < params.minDurationSec || params.durationSec > params.maxDurationSec) {
    hardFailures.push(
      `Duration ${params.durationSec}s outside agreed ${params.minDurationSec}-${params.maxDurationSec}s window`,
    );
  }
  if (params.lufs === null || params.lufs < -16.0 || params.lufs > -13.5) {
    hardFailures.push(`Integrated loudness ${params.lufs} LUFS outside -16.0..-13.5 target`);
  }
  if (params.truePeak === null || params.truePeak > -1.0) {
    hardFailures.push(`True peak ${params.truePeak} dBTP exceeds -1.0 dBTP ceiling`);
  }
  if (params.silenceCount > 0) {
    hardFailures.push(`Detected ${params.silenceCount} dead silence window(s) >0.6s`);
  }
  if (hardFailures.length > 0) {
    return {
      pass: false,
      verdict: `FAIL (Hard Gate: ${hardFailures.length})`,
      summary: hardFailures.join("; "),
    };
  }

  try {
    // Downscale 4-5MB contact-sheet PNG into a crisp ~180KB JPEG so vision models inspect all 6 tiles reliably at detail:high
    const qaJpgPath = params.qaBeatsPath.replace(/\.png$/i, "-vision.jpg");
    const conv = await runProc("ffmpeg", [
      "-y",
      "-v",
      "error",
      "-i",
      params.qaBeatsPath,
      "-vf",
      "scale=1080:-2:flags=lanczos",
      "-q:v",
      "4",
      qaJpgPath,
    ]);
    const [qaBytes, coverBytes] = await Promise.all([
      fs.readFile(conv.code === 0 ? qaJpgPath : params.qaBeatsPath),
      fs.readFile(params.coverPath),
    ]);
    const qaMime = conv.code === 0 ? "image/jpeg" : "image/png";
    const qaUri = `data:${qaMime};base64,${qaBytes.toString("base64")}`;
    const coverUri = `data:image/jpeg;base64,${coverBytes.toString("base64")}`;

    const doVisionReq = () =>
      gatewayFetch("openrouter", "/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "HTTP-Referer": "https://fly.io/hackmas/",
          "X-Title": "deep-creator-sprite-vision-qa",
        },
        body: JSON.stringify({
          model: process.env.CREATOR_LLM_MODEL || "openai/gpt-4.1-mini",
          temperature: 0.1,
          max_tokens: 450,
          response_format: { type: "json_object" },
          messages: [
            {
              role: "system",
              content:
                'You are a strict broadcast Video QA Inspector. Image 1 is a 3x2 contact sheet of 6 vertical 9:16 video frames (thin dark borders separate the 6 tiles; a dark kinetic caption pill near the bottom and dark code blocks on light webpages are normal). Image 2 is the 9:16 editorial cover. FAIL immediately if ANY tile is an entire solid-black/empty frame, OR shows internal production storyboard cards, "Wardrobe Lock" labels, "BEAT 1/5" debug pills, clipped captions, or unreadable text. Verify real creator portrait photography AND real webpage proof frames are visible across the 6 tiles. Return JSON where p0, p1, p2 are integer defect counts (MUST be 0 when pass is true): { "pass": true|false, "p0": 0, "p1": 0, "p2": 0, "summary": "concise verdict" }.',
            },
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: `Measured audio: ${params.durationSec}s (window ${params.minDurationSec}-${params.maxDurationSec}s), ${params.lufs} LUFS, ${params.truePeak} dBTP, ${params.silenceCount} silences.\nTranscript: ${params.transcript}`,
                },
                { type: "image_url", image_url: { url: qaUri, detail: "high" } },
                { type: "image_url", image_url: { url: coverUri, detail: "high" } },
              ],
            },
          ],
        }),
        signal: AbortSignal.timeout(45_000),
      });

    let res = await doVisionReq();
    if (res.status === 429 || res.status >= 500) {
      await Bun.sleep(1000);
      res = await doVisionReq();
    }
    if (!res.ok) {
      return {
        pass: false,
        verdict: `FAIL (Vision QA HTTP ${res.status})`,
        summary: `Vision QA gateway returned HTTP ${res.status} — failing closed so unverified frames cannot be marked in_review.`,
      };
    }
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
    };
    if (params.usage && json.usage) {
      params.usage.recordLlm({
        model: process.env.CREATOR_LLM_MODEL || "openai/gpt-4.1-mini",
        promptTokens: json.usage.prompt_tokens ?? 1200,
        completionTokens: json.usage.completion_tokens ?? 120,
        providerCostUsd: json.usage.cost,
      });
    }
    const parsed = parseJsonObject<{
      pass?: boolean;
      p0?: number;
      p1?: number;
      p2?: number;
      summary?: string;
    }>(json.choices?.[0]?.message?.content || "{}");
    const pass = Boolean(parsed.pass) && (parsed.p0 ?? 0) === 0 && (parsed.p1 ?? 0) === 0;
    return {
      pass,
      verdict: `${pass ? "PASS" : "FAIL"} (P0:${parsed.p0 ?? 0} P1:${parsed.p1 ?? 0} P2:${parsed.p2 ?? 0})`,
      summary: parsed.summary || "Visual QA completed.",
    };
  } catch (err) {
    return {
      pass: false,
      verdict: "FAIL (Vision QA Error)",
      summary: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Deterministic Service-Layer Production Launcher:
 * Enforces:
 * 1. Accepted commercial quote exists in THIS customer's store.
 * 2. Deliverable is in `brief_locked` or `revision_requested` state (NEVER auto-locks a pitched brief!).
 * 3. Persists job lifecycle in SQLite (`render_jobs`), increments version on revisions, captures real
 *    multi-section webpage evidence, renders consumer-facing editorial visuals (ZERO storyboard cards!),
 *    calibrates duration to `[minDurationSec, maxDurationSec]`, runs multimodal Vision QA gate, and
 *    rolls deliverable back to `brief_locked` on any failure!
 */
export async function startDeliverableProduction(params: {
  auth: AuthContext;
  deliverableId: string;
  revisionNotesOverride?: string;
  productionConfig?: PartialProductionConfig;
  simulateFailure?: boolean;
}): Promise<{
  job: PersistedRenderJob;
  deliverable: TenantDeliverable;
  productionConfig: ProductionConfig;
}> {
  const store = openCustomerStore(params.auth);
  const existing = store.getDeliverable(params.deliverableId);
  if (!existing) {
    throw new Error(`Deliverable not found: ${params.deliverableId}`);
  }
  if (
    params.auth.role !== "owner" &&
    (params.auth.authVia === "gateway" || process.env.REQUIRE_GATEWAY_AUTH === "1")
  ) {
    if (params.auth.fundedDeliverableId !== params.deliverableId) {
      const err = new Error(
        "engagement_fee_required: Verified engagement deposit for this deliverable is required before starting production.",
      ) as Error & { statusCode?: number; code?: string };
      err.statusCode = 402;
      err.code = "engagement_fee_required";
      throw err;
    }
  }
  const acceptedQuote = store.getAcceptedQuote(existing.quoteId, existing.threadId);
  if (!acceptedQuote) {
    throw new Error(
      "Cannot start production without an accepted commercial quote. Accept a quote first.",
    );
  }
  if (existing.status !== "brief_locked" && existing.status !== "revision_requested") {
    throw new Error(
      `Deliverable ${existing.id} is '${existing.status}' — customer must lock the creative brief (or request a revision) before production can start.`,
    );
  }

  // Atomic synchronous claim BEFORE any async work (prevents double-start races)
  const claim = store.claimDeliverableForProduction(existing.id);
  if (!claim.claimed || !claim.previousStatus) {
    throw new Error(
      `Deliverable ${existing.id} is '${claim.previousStatus ?? existing.status}' — production cannot be claimed.`,
    );
  }

  // Increment version on fresh revision, but do NOT double-increment when retrying a failed attempt of the same version
  const nextVersion =
    claim.previousStatus === "revision_requested" && !existing.lastError
      ? existing.version + 1
      : existing.version;
  const epSlug = versionedSlug(existing.episodeSlug, nextVersion);
  const jobId = `tjob_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
  // Always preserve customer's revisionNotes across failure/restart retries!
  const effectiveRevisionNotes =
    params.revisionNotesOverride !== undefined
      ? params.revisionNotesOverride
      : existing.revisionNotes;

  let brollUrl = "";
  let safetyVerdictSummary = "Skipped (simulated failure)";
  let safetyDurationMs = 0;
  let cast!: CastProfile;
  let prodConfig!: ProductionConfig;
  let outfit = "";
  let job!: PersistedRenderJob;
  let producing!: TenantDeliverable;

  try {
    // Validate public HTTPS brollUrl up front (deterministic SSRF check)
    brollUrl = existing.brollUrl.trim();
    if (brollUrl) {
      await assertSafePublicUrl(brollUrl);
    }

    // Independent fresh-context Safety & Brand-Fit Reviewer Agent before production starts
    const safetyStartedMs = Date.now();
    if (!params.simulateFailure) {
      const review = await runSafetyReviewerAgent({
        title: existing.title,
        hookAngle: existing.brief?.hookAngle,
        proofPoints: existing.brief?.keyProofPoints,
        stylingNotes: existing.brief?.stylingNotes,
        revisionNotes: effectiveRevisionNotes,
      });
      if (!review.approved) {
        throw new Error(
          `Production blocked by independent safety reviewer (${review.category}): ${review.reason}`,
        );
      }
      safetyVerdictSummary = `Approved (${review.category}): ${review.reason}`;
    }
    safetyDurationMs = Date.now() - safetyStartedMs;

    const activePersonaId = await getActivePersonaId();
    cast = await loadCastProfile(activePersonaId);
    prodConfig = await resolveProductionConfig({
      castDir: path.join(CAST_ROOT, cast.id),
      override: params.productionConfig,
    });
    const weather = cast.bible
      ? await fetchCityWeather(
          cast.bible.city,
          cast.bible.latitude,
          cast.bible.longitude,
        ).catch(() => null)
      : null;
    const weatherOutfit = pickOutfitForWeather(cast, weather);
    outfit = resolveEffectiveOutfit(existing.brief?.stylingNotes, weatherOutfit);

    job = store.createRenderJob({
      id: jobId,
      threadId: existing.threadId,
      deliverableId: existing.id,
      version: nextVersion,
      episodeSlug: epSlug,
      initialLog: `Queued isolated render ${jobId} (v${nextVersion}, quote ${acceptedQuote.id}, mode=${prodConfig.execution.mode}, aRoll=${prodConfig.aRoll.provider}, bRoll=${prodConfig.bRoll.provider})`,
    });

    producing = store.attachProductionJob(existing.id, {
      episodeSlug: epSlug,
      outfit,
      productionConfigJson: JSON.stringify(prodConfig),
      activeJobId: jobId,
      quoteId: acceptedQuote.id,
      version: nextVersion,
      revisionNotes: effectiveRevisionNotes,
      lastError: "",
    });
  } catch (err) {
    store.rollbackDeliverableProductionClaim(existing.id, claim.previousStatus);
    throw err;
  }

  void (async () => {
    const renderUsage = new UsageCollector(jobId);
    const renderStartedMs = Date.now();
    const nostaSteps: NostaStepReport[] = [
      {
        id: "safety_review",
        name: "Independent Safety & Brand-Fit Review",
        kind: "agent",
        role: "review",
        status: "complete",
        summary: safetyVerdictSummary,
        durationMs: safetyDurationMs,
        verdict: "PASS",
        output: safetyVerdictSummary,
      },
    ];
    let nostaFlow: { flowId: string; flowUrl: string } | null = null;
    try {
      if (params.simulateFailure) {
        throw new Error("Simulated render failure for recovery verification");
      }
      const brand = store.getBrandProfile();
      if (prodConfig.delivery.nostaSync || prodConfig.execution.mode === "nosta_workflow") {
        nostaFlow = await startNostaProductionFlow({
          deliverableId: existing.id,
          version: nextVersion,
          title: existing.title,
          brandName: brand.brandName,
          customerId: params.auth.customerId,
          episodeSlug: epSlug,
          mode: prodConfig.execution.mode === "nosta_workflow" ? "yaml" : "local",
          definitionName: prodConfig.execution.nostaDefinition,
          workspace: prodConfig.execution.nostaWorkspace,
          extraValues: {
            brollUrl,
            stylingNotes: existing.brief?.stylingNotes || "",
            outfit,
            revisionNotes: effectiveRevisionNotes || "",
          },
          briefSummary: [
            `Title: ${existing.title}`,
            existing.brief?.hookAngle ? `Hook: ${existing.brief.hookAngle}` : "",
            existing.brief?.keyProofPoints?.length
              ? `Proof points: ${existing.brief.keyProofPoints.join("; ")}`
              : "",
            existing.brief?.tradeoffOrCaveat ? `Caveat: ${existing.brief.tradeoffOrCaveat}` : "",
            brollUrl ? `Receipt URL: ${brollUrl}` : "",
            effectiveRevisionNotes ? `Revision notes: ${effectiveRevisionNotes}` : "",
          ]
            .filter(Boolean)
            .join("\n"),
          onError: (detail) => {
            store.updateRenderJob(jobId, { appendLog: `Nosta Flow warning: ${detail}` });
          },
        }).catch((err) => {
          store.updateRenderJob(jobId, {
            appendLog: `Nosta Flow warning: ${err instanceof Error ? err.message : String(err)}`,
          });
          return null;
        });
        if (nostaFlow) {
          store.updateRenderJob(jobId, {
            appendLog: `Nosta Flow bound: ${nostaFlow.flowId} (${nostaFlow.flowUrl})`,
          });
          if (prodConfig.execution.mode === "local_pipeline") {
            void syncNostaProductionFlow({
              flowId: nostaFlow.flowId,
              status: "running",
              steps: nostaSteps,
            });
          }
        }
      }

      // If execution.mode === "nosta_workflow", hand off to the registered Nosta YAML workflow
      // (e.g. `produce_ugc_short`) and await external clip ingestion instead of duplicating it here!
      if (prodConfig.execution.mode === "nosta_workflow") {
        if (!nostaFlow) {
          throw new Error(
            `Nosta workflow dispatch failed (definition=${prodConfig.execution.nostaDefinition || "unset"}). Ensure the 'nosta' Sprites Connector is attached and the workflow definition exists.`,
          );
        }
        store.updateRenderJob(jobId, {
          state: "producing_assets",
          appendLog: `Delegated to Nosta workflow '${prodConfig.execution.nostaDefinition}' (${nostaFlow.flowId}); upload finished clips to assemble.`,
        });
        return;
      }

      const epDir = path.join(getTenantMediaDir(params.auth.customerId), epSlug);
      const clipsDir = path.join(epDir, "clips");
      const framesDir = path.join(epDir, "frames");
      const brollDir = path.join(epDir, "broll");
      await fs.mkdir(clipsDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(framesDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(brollDir, { recursive: true, mode: 0o700 });

      const ckpt = await createSpriteCheckpoint(`pre-render-${epSlug}`);
      if (ckpt) {
        store.updateRenderJob(jobId, {
          checkpointId: ckpt,
          appendLog: `Sprite checkpoint: ${ckpt}`,
        });
      }

      // STAGE 1: Composable B-roll evidence capture (`static_sections` | `scrolling_video` | `external_broll` | `none`)
      store.updateRenderJob(jobId, {
        state: "capturing_evidence",
        appendLog:
          brollUrl && prodConfig.bRoll.provider !== "none" && prodConfig.bRoll.provider !== "external_broll"
            ? `Capturing ${prodConfig.bRoll.provider} chrome-free mobile evidence from ${brollUrl}`
            : `B-roll stage set to ${prodConfig.bRoll.provider}`,
      });
      let evidence: MultiSectionWebCapture | null = null;
      const evidenceStartedMs = Date.now();
      if (brollUrl && prodConfig.bRoll.provider === "scrolling_video") {
        evidence = await captureScrollingWebBroll({
          url: brollUrl,
          outDir: brollDir,
          maxSections: prodConfig.bRoll.maxSections,
          durationSec: Math.max(6, prodConfig.bRoll.durationSec * 2),
        });
        store.updateRenderJob(jobId, {
          appendLog: `Captured live scrolling MP4 (${evidence.scrollingVideo?.filename || "fallback"}) + ${evidence.sections.length} section(s) from "${evidence.pageTitle}"`,
        });
      } else if (brollUrl && prodConfig.bRoll.provider === "static_sections") {
        evidence = await captureMultiSectionWebBroll({
          url: brollUrl,
          outDir: brollDir,
          maxSections: prodConfig.bRoll.maxSections,
        });
        store.updateRenderJob(jobId, {
          appendLog: `Captured ${evidence.sections.length} mobile receipt section(s) from "${evidence.pageTitle}" (${evidence.visibleHeadings.length} headings extracted)`,
        });
      }
      nostaSteps.push({
        id: "capture_web_evidence",
        name: "Capture Chrome-Free Mobile Webpage Receipts",
        kind: "command",
        status: "complete",
        summary: evidence
          ? `${prodConfig.bRoll.provider}: ${evidence.sections.length} section(s)${evidence.scrollingVideo ? ` + ${evidence.scrollingVideo.filename}` : ""} from ${evidence.url}`
          : `B-roll mode: ${prodConfig.bRoll.provider}`,
        durationMs: Date.now() - evidenceStartedMs,
        output: evidence ? `${evidence.pageTitle} (${evidence.visibleHeadings.length} headings)` : prodConfig.bRoll.provider,
      });
      if (nostaFlow) {
        void syncNostaProductionFlow({ flowId: nostaFlow.flowId, status: "running", steps: nostaSteps });
      }

      // STAGE 2: Composable A-Roll Source (`external_clips` | `custom_api_video` | `still_tts`)
      const heroStill = await resolveCreatorWardrobeStill(
        cast,
        outfit,
        existing.brief?.stylingNotes,
      );
      const heroDst = path.join(framesDir, "hero-wardrobe.jpg");
      if (heroStill) {
        await fs.copyFile(heroStill, heroDst);
      } else if (evidence?.sections[0]?.path) {
        await fs.copyFile(evidence.sections[0].path, heroDst);
      } else if (cast.profileCardPath) {
        await fs.copyFile(cast.profileCardPath, heroDst);
      }

      const clipFiles: string[] = [];
      let coverKicker = brand.brandName.slice(0, 24).toUpperCase();
      let coverTitle = existing.title.slice(0, 44);

      if (prodConfig.aRoll.provider === "external_clips") {
        const uploaded = (await fs.readdir(clipsDir))
          .filter((f) => /\.mp4$/i.test(f) && !f.startsWith("."))
          .sort();
        if (uploaded.length === 0) {
          throw new Error(
            `aRoll.provider='external_clips' requires at least 1 uploaded .mp4 file in ${clipsDir}.`,
          );
        }
        clipFiles.push(...uploaded);
        store.updateRenderJob(jobId, {
          state: "producing_assets",
          appendLog: `Using ${uploaded.length} external A-roll clip(s): ${uploaded.join(", ")}`,
        });
      } else {
        // Generate evidence-grounded, cliché-checked script calibrated to targetDurationSec
        let targetWords = Math.round(existing.targetDurationSec * 2.75);
        const talkingPoints = store.listTalkingPoints(30);
        let finalScript: Awaited<ReturnType<typeof generateGroundedEditorialScript>> | null = null;
        let beatWavs: string[] = [];
        let bestDelta = Number.POSITIVE_INFINITY;

        for (let attempt = 1; attempt <= 3; attempt++) {
          store.updateRenderJob(jobId, {
            state: "producing_assets",
            appendLog: `Attempt ${attempt}: generating evidence-grounded 5-beat script (target ~${targetWords} words for ${existing.minDurationSec}-${existing.maxDurationSec}s window)`,
          });

          const script = await generateGroundedEditorialScript({
            cast,
            brandName: brand.brandName,
            deliverable: producing,
            evidence,
            talkingPoints,
            targetWords,
            revisionNotes: effectiveRevisionNotes,
            usage: renderUsage,
          });

          const wavPaths: string[] = [];
          let rawWavSec = 0;
          for (let i = 0; i < script.beats.length; i++) {
            const beat = script.beats[i];
            const idx = String(i + 1).padStart(2, "0");
            const wavPath = path.join(clipsDir, `beat-a${attempt}-${idx}.wav`);
            await synthesizeSpeechDeepgram(
              beat.spokenLine,
              wavPath,
              cast.voiceProfile.deepgram_tts_voice,
            );
            renderUsage.recordDeepgramTts(
              cast.voiceProfile.deepgram_tts_voice,
              beat.spokenLine.length,
            );
            rawWavSec += await probeDuration(wavPath);
            wavPaths.push(wavPath);
          }

          const actualWords = script.beats
            .map((b) => b.spokenLine)
            .join(" ")
            .trim()
            .split(/\s+/)
            .filter(Boolean).length;
          const trimOverhead = 0.55 * script.beats.length;
          const estDur = Number(Math.max(5, rawWavSec - trimOverhead).toFixed(1));
          const delta = Math.abs(estDur - existing.targetDurationSec);
          if (delta < bestDelta) {
            bestDelta = delta;
            finalScript = script;
            beatWavs = wavPaths;
          }

          const safeMin = existing.minDurationSec + 1.5;
          const safeMax = existing.maxDurationSec - 1.5;
          if (estDur >= safeMin && estDur <= safeMax) {
            store.updateRenderJob(jobId, {
              appendLog: `Audio pacing locked on attempt ${attempt}: ${actualWords} words -> raw ${rawWavSec.toFixed(1)}s, est assembled ~${estDur}s (window ${existing.minDurationSec}-${existing.maxDurationSec}s)`,
            });
            break;
          }
          if (attempt < 3) {
            const measuredWps = actualWords / Math.max(8, estDur);
            targetWords = Math.max(
              95,
              Math.min(200, Math.round(existing.targetDurationSec * measuredWps)),
            );
            store.updateRenderJob(jobId, {
              appendLog: `Est assembled ~${estDur}s (raw ${rawWavSec.toFixed(1)}s, ${actualWords} words, ${measuredWps.toFixed(2)} wps) outside ${existing.minDurationSec}-${existing.maxDurationSec}s safe window; recalibrating to ~${targetWords} words (attempt ${attempt + 1})`,
            });
          }
        }

        if (!finalScript) {
          throw new Error("Script generation did not produce an output");
        }
        coverKicker = finalScript.coverKicker;
        coverTitle = finalScript.coverTitle;

        await fs.writeFile(
          path.join(epDir, "script.json"),
          JSON.stringify(
            {
              deliverableId: existing.id,
              version: nextVersion,
              slug: epSlug,
              quoteId: acceptedQuote.id,
              title: existing.title,
              outfit,
              brollUrl,
              productionConfig: prodConfig,
              revisionNotes: effectiveRevisionNotes,
              evidence: evidence
                ? {
                    url: evidence.url,
                    pageTitle: evidence.pageTitle,
                    sections: evidence.sections.map((s) => s.filename),
                    scrollingVideo: evidence.scrollingVideo?.filename ?? null,
                    visibleHeadings: evidence.visibleHeadings,
                  }
                : null,
              ...finalScript,
            },
            null,
            2,
          ) + "\n",
          "utf-8",
        );

        // Render A-roll beat clips via configured provider (`custom_api_video` or `still_tts`)
        const portraitPositions = ["16%", "20%", "14%"];
        const portraitZooms = [1.0, 1.07, 1.03];
        let portraitIdx = 0;
        let proofIdx = 0;

        for (let i = 0; i < finalScript.beats.length; i++) {
          const beat = finalScript.beats[i];
          const idx = String(i + 1).padStart(2, "0");
          const framePng = path.join(framesDir, `frame-${idx}.png`);
          const wavPath = beatWavs[i];
          const mp4Name = `clip-${idx}.mp4`;
          const mp4Path = path.join(clipsDir, mp4Name);

          let renderedViaConnector = false;
          if (beat.visualKind !== "web_proof" && prodConfig.aRoll.provider === "custom_api_video") {
            const clipDur = await probeDuration(wavPath).catch(() => 8);
            const generated = await invokeCustomVideoConnector({
              connectorHint: prodConfig.aRoll.connectorHint,
              referenceImagePath: heroDst,
              spokenLine: beat.spokenLine,
              durationSec: clipDur,
              outMp4Path: mp4Path,
            }).catch(() => null);
            renderedViaConnector = Boolean(generated);
          }

          if (!renderedViaConnector) {
            if (beat.visualKind === "web_proof" && evidence && evidence.sections.length > 0) {
              const sec = evidence.sections[proofIdx % evidence.sections.length];
              proofIdx++;
              await fs.copyFile(sec.path, framePng);
            } else {
              await renderEditorialPortraitFrame({
                outPngPath: framePng,
                photoPath: heroDst,
                objectPositionY: portraitPositions[portraitIdx % portraitPositions.length],
                zoomScale: portraitZooms[portraitIdx % portraitZooms.length],
              });
              portraitIdx++;
            }
            await buildScratchClipFromAudio(framePng, wavPath, mp4Path);
          }
          clipFiles.push(mp4Name);
          store.updateRenderJob(jobId, {
            appendLog: `Beat ${i + 1}/${finalScript.beats.length} (${renderedViaConnector ? "custom_api_video" : beat.visualKind}) rendered`,
          });
        }
      }

      // Cross-seam B-roll overlays driven by ProductionConfig (supports live scrolling MP4 OR static PNGs!)
      const brollPlans: AssemblePlan["broll"] = [];
      const bDur = prodConfig.bRoll.durationSec;
      if (prodConfig.bRoll.provider === "scrolling_video" && evidence?.scrollingVideo) {
        brollPlans.push({
          file: evidence.scrollingVideo.filename,
          bridge_seam: 1,
          pre_seam: 0.9,
          duration: bDur,
          trim_start: 0,
        });
        if (clipFiles.length >= 4 && evidence.scrollingVideo.durationSec >= bDur * 1.6) {
          brollPlans.push({
            file: evidence.scrollingVideo.filename,
            bridge_seam: 2,
            pre_seam: 0.8,
            duration: bDur,
            trim_start: Number(Math.max(0.5, evidence.scrollingVideo.durationSec - bDur).toFixed(2)),
          });
        }
      } else if (evidence && evidence.sections.length > 0 && prodConfig.bRoll.provider !== "none") {
        brollPlans.push({
          file: evidence.sections[0].filename,
          bridge_seam: 1,
          pre_seam: 0.9,
          duration: bDur,
          zoom: "in",
        });
        if (evidence.sections.length >= 2 && clipFiles.length >= 4) {
          brollPlans.push({
            file: evidence.sections[evidence.sections.length - 1].filename,
            bridge_seam: 2,
            pre_seam: 0.8,
            duration: bDur,
            zoom: "out",
          });
        }
      }

      const plan: AssemblePlan = {
        clips: clipFiles,
        broll: brollPlans,
        crossfade_sec: prodConfig.audio.crossfadeSec,
        ambient_db: prodConfig.audio.ambientDb,
        caption_y: prodConfig.captions.captionY,
        replacements: [],
        cover: {
          frame: "frames/hero-wardrobe.jpg",
          kicker: coverKicker,
          title: coverTitle,
          out: "cover-9x16.jpg",
        },
      };
      await fs.writeFile(
        path.join(epDir, "assemble_plan.json"),
        JSON.stringify(plan, null, 2) + "\n",
        "utf-8",
      );

      store.updateRenderJob(jobId, {
        state: "assembling",
        appendLog: "Assembling via Deepgram Nova-3 ASR, Chromium kinetic captions, & FFmpeg -14.5 LUFS master",
      });
      const assembleStartedMs = Date.now();
      const finalAssemble = await assembleEpisode(
        epDir,
        plan,
        cast.displayName,
        `@${cast.id}`,
      );
      renderUsage.recordDeepgramStt(finalAssemble.durationSec * 2);
      renderUsage.recordSpriteRender((Date.now() - renderStartedMs) / 1000);
      nostaSteps.push({
        id: "assemble_master",
        name: "Deepgram Nova-3 ASR, Kinetic Captions & -14.5 LUFS Master",
        kind: "command",
        status: "complete",
        summary: `${finalAssemble.durationSec}s · ${finalAssemble.audioCheck.integrated_lufs} LUFS · ${finalAssemble.audioCheck.true_peak_dbtp} dBTP`,
        durationMs: Date.now() - assembleStartedMs,
        output: finalAssemble.transcript.slice(0, 600),
      });

      // STAGE 3: Configurable Final-Frame Vision QA + Audio + Duration Gate
      store.updateRenderJob(jobId, {
        state: "qa_checking",
        appendLog: `Running QA gate (${prodConfig.qa.gate}): duration=${finalAssemble.durationSec}s, ${finalAssemble.audioCheck.integrated_lufs} LUFS, ${finalAssemble.audioCheck.true_peak_dbtp} dBTP, silences=${finalAssemble.audioCheck.silence_windows.length}`,
      });
      const qaStartedMs = Date.now();
      const qa =
        prodConfig.qa.gate === "none"
          ? { pass: true, verdict: "SKIPPED (qa.gate=none)", summary: "QA gate skipped by config." }
          : await runFinalFrameVisionQa({
              qaBeatsPath: finalAssemble.qaSheets.beats,
              coverPath: finalAssemble.coverPath || path.join(epDir, "cover-9x16.jpg"),
              durationSec: finalAssemble.durationSec,
              minDurationSec: existing.minDurationSec,
              maxDurationSec: existing.maxDurationSec,
              lufs: finalAssemble.audioCheck.integrated_lufs ?? null,
              truePeak: finalAssemble.audioCheck.true_peak_dbtp ?? null,
              silenceCount: finalAssemble.audioCheck.silence_windows.length,
              transcript: finalAssemble.transcript,
              usage: renderUsage,
            });

      nostaSteps.push({
        id: "vision_qa",
        name: "Multimodal Final-Frame Vision QA & Audio Gate",
        kind: "agent",
        role: "review",
        status: qa.pass ? "complete" : "errored",
        summary: `${qa.verdict} — ${qa.summary}`,
        durationMs: Date.now() - qaStartedMs,
        verdict: qa.pass ? "PASS" : "FAIL",
        output: qa.summary,
      });

      if (!qa.pass) {
        throw new Error(`Final-frame QA gate blocked delivery: ${qa.verdict} — ${qa.summary}`);
      }

      let nostaArtifactUrl: string | undefined;
      if (nostaFlow) {
        const pub = await publishNostaDeliverableArtifact({
          flowId: nostaFlow.flowId,
          creatorName: cast.displayName,
          brandName: brand.brandName,
          title: existing.title,
          version: nextVersion,
          episodeSlug: epSlug,
          epDir,
          durationSec: finalAssemble.durationSec,
          lufs: finalAssemble.audioCheck.integrated_lufs ?? null,
          truePeak: finalAssemble.audioCheck.true_peak_dbtp ?? null,
          silenceCount: finalAssemble.audioCheck.silence_windows.length,
          qaVerdict: qa.verdict,
          qaSummary: qa.summary,
          outfit,
          brollUrl,
          transcript: finalAssemble.transcript,
          onError: (detail) => {
            store.updateRenderJob(jobId, { appendLog: `Nosta Artifact warning: ${detail}` });
          },
        }).catch((err) => {
          store.updateRenderJob(jobId, {
            appendLog: `Nosta Artifact warning: ${err instanceof Error ? err.message : String(err)}`,
          });
          return null;
        });
        nostaArtifactUrl = pub?.artifactUrl;
        nostaSteps.push({
          id: "customer_approval",
          name: "Client Cut Review & Approval",
          kind: "approval",
          status: "queued",
          summary: `Awaiting ${brand.brandName} approval on cut v${nextVersion}`,
          output: nostaArtifactUrl ? `Deliverable artifact: ${nostaArtifactUrl}` : "Cut in review",
        });
        await syncNostaProductionFlow({
          flowId: nostaFlow.flowId,
          status: "running",
          steps: nostaSteps,
        }).catch(() => {});
      }

      renderUsage.recordPinecone("upsert");
      const usageSummary = renderUsage.summary();
      store.updateRenderJob(jobId, {
        state: "ready",
        durationSec: finalAssemble.durationSec,
        lufs: finalAssemble.audioCheck.integrated_lufs ?? undefined,
        truePeak: finalAssemble.audioCheck.true_peak_dbtp ?? undefined,
        silenceCount: finalAssemble.audioCheck.silence_windows.length,
        qaVerdict: qa.verdict,
        qaSummary: qa.summary,
        transcript: finalAssemble.transcript,
        usage: usageSummary,
        appendLog: `READY: ${finalAssemble.durationSec}s · ${finalAssemble.audioCheck.integrated_lufs} LUFS · ${finalAssemble.audioCheck.true_peak_dbtp} dBTP · silences=${finalAssemble.audioCheck.silence_windows.length} · QA=${qa.verdict} · raw=$${usageSummary.rawTotalUsd.toFixed(4)}${nostaArtifactUrl ? ` · Nosta=${nostaArtifactUrl}` : ""}`,
      });

      let boxExportResult: { ok: boolean; uploaded: string[]; detail: string } | null = null;
      if (prodConfig.delivery.boxExport) {
        const candidateFiles = [
          path.join(epDir, "final.mp4"),
          path.join(epDir, "qa-beats.png"),
          path.join(epDir, "qa-audio.json"),
          path.join(epDir, "captions.srt"),
        ];
        const existingBoxFiles: string[] = [];
        for (const fp of candidateFiles) {
          try {
            await fs.access(fp);
            existingBoxFiles.push(fp);
          } catch {
            // optional artifact absent
          }
        }
        if (existingBoxFiles.length > 0) {
          boxExportResult = await uploadEpisodeToBox(
            `${params.auth.customerId}-${epSlug}`,
            existingBoxFiles,
          ).catch((err) => ({
            ok: false,
            uploaded: [],
            detail: `Box export warning: ${err instanceof Error ? err.message : String(err)}`,
          }));
          if (boxExportResult.ok) {
            store.updateRenderJob(jobId, {
              appendLog: `Box connector export: ${boxExportResult.detail}`,
            });
          }
        }
      }

      const mergedEvidence: Record<string, unknown> = {
        ...(evidence
          ? {
              url: evidence.url,
              pageTitle: evidence.pageTitle,
              sectionsCaptured: evidence.sections.map((s) => s.filename),
              headingsCount: evidence.visibleHeadings.length,
            }
          : {}),
        ...(nostaFlow
          ? {
              nosta: {
                flowId: nostaFlow.flowId,
                flowUrl: nostaFlow.flowUrl,
                ...(nostaArtifactUrl ? { artifactUrl: nostaArtifactUrl } : {}),
              },
            }
          : {}),
        ...(boxExportResult?.ok
          ? {
              box: {
                uploaded: boxExportResult.uploaded,
                detail: boxExportResult.detail,
              },
            }
          : {}),
      };

      store.transitionDeliverableStatus(existing.id, "in_review", {
        quoteId: acceptedQuote.id,
        version: nextVersion,
        episodeSlug: epSlug,
        outfit,
        jobId,
        durationSec: finalAssemble.durationSec,
        lufs: finalAssemble.audioCheck.integrated_lufs ?? undefined,
        truePeak: finalAssemble.audioCheck.true_peak_dbtp ?? undefined,
        silenceCount: finalAssemble.audioCheck.silence_windows.length,
        qaVerdict: qa.verdict,
        qaSummary: qa.summary,
        lastError: "",
        evidence: Object.keys(mergedEvidence).length > 0 ? mergedEvidence : undefined,
      });

      // Sync completed cut strictly into THIS customer's isolated Pinecone namespace
      await upsertEpisodeMemory({
        id: `${params.auth.customerId}:del:${epSlug}`,
        personaId: store.pineconeNamespace,
        slug: epSlug,
        date: new Date().toISOString().slice(0, 10),
        title: `${existing.title} (v${nextVersion})`,
        topic: brollUrl || brand.brandName,
        framing: "brand-deliverable",
        outfit,
        tone: "editorial-ugc",
        summary: finalAssemble.transcript,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const usageSummary = renderUsage.summary();
      if (nostaFlow) {
        nostaSteps.push({
          id: "render_error",
          name: "Production Error",
          kind: "command",
          status: "errored",
          summary: msg.slice(0, 180),
          output: msg,
        });
        void syncNostaProductionFlow({
          flowId: nostaFlow.flowId,
          status: "errored",
          steps: nostaSteps,
        });
      }
      store.updateRenderJob(jobId, {
        state: "failed",
        error: msg,
        usage: usageSummary.events.length > 0 ? usageSummary : undefined,
        appendLog: `FAILED: ${msg}`,
      });
      // Deterministic failure recovery: preserve customer's revisionNotes untouched, record failure in lastError
      const rollbackStatus = effectiveRevisionNotes.trim().length > 0
        ? "revision_requested"
        : "brief_locked";
      try {
        store.transitionDeliverableStatus(existing.id, rollbackStatus, {
          revisionNotes: effectiveRevisionNotes,
          lastError: `Render v${nextVersion} failed: ${msg}`,
        });
      } catch {}
      store.logInteraction(
        existing.threadId,
        "deliverable_failed",
        `Render ${jobId} (v${nextVersion}) failed and recovered to ${rollbackStatus}: ${msg.slice(0, 160)}`,
      );
    }
  })();

  return { job, deliverable: producing, productionConfig: prodConfig };
}

export const CONTRACTOR_TOOLS = [
  {
    type: "function",
    function: {
      name: "research_client_brand",
      description:
        "Search the live web (or scrape a verified public HTTPS brand page into clean Markdown) via Context.dev so every talking point is grounded in real facts.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Concrete search query about the client's product or site.",
          },
          url: {
            type: "string",
            description: "Optional verified public HTTPS URL to scrape via Context.dev /v1/web/scrape.",
          },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "analyze_top_ugc_ads",
      description:
        "Research top-performing UGC ads, winning 3-second hook patterns, pacing structures, and proof devices by other creators in the client's category via Context.dev so you can take creative inspiration while keeping an authentic, non-shill voice.",
      parameters: {
        type: "object",
        properties: {
          category: {
            type: "string",
            description: "Product category or vertical (e.g. 'developer tools SaaS', 'real estate calculator app', 'coffee subscription').",
          },
          platform: {
            type: "string",
            enum: ["tiktok", "instagram_reels", "youtube_shorts", "meta_ads", "all"],
            description: "Target short-form platform to focus ad teardown research on.",
          },
          referenceUrl: {
            type: "string",
            description: "Optional verified public HTTPS reference URL or ad breakdown to inspect.",
          },
        },
        required: ["category"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "save_talking_points",
      description:
        "Persist structured talking points, verified product facts, hook ideas, creative red lines, client commitments, or open questions into this client's isolated SQLite + Pinecone context layer. Use a stable slotKey (e.g. 'commercial:primary_terms', 'confidential:project_snowdrop', 'creative:primary_hook') to cleanly supersede prior versions without duplicates.",
      parameters: {
        type: "object",
        properties: {
          productSummary: { type: "string" },
          targetAudience: { type: "string" },
          toneNotes: { type: "string" },
          points: {
            type: "array",
            items: {
              type: "object",
              properties: {
                category: {
                  type: "string",
                  enum: [
                    "verified_fact",
                    "hook_angle",
                    "red_line",
                    "commitment",
                    "open_question",
                    "visual_receipt",
                  ],
                },
                slotKey: { type: "string" },
                content: { type: "string" },
                confidence: { type: "string", enum: ["confirmed", "proposed"] },
              },
              required: ["category", "content"],
            },
          },
        },
        required: ["points"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "propose_or_update_quote",
      description:
        "Create or counter-propose a structured independent contractor quote for this client. NOTE: You can ONLY set status to 'draft', 'proposed', or 'countered' — ONLY the authenticated customer can explicitly accept a quote via the Accept button or API.",
      parameters: {
        type: "object",
        properties: {
          quoteId: { type: "string" },
          title: { type: "string" },
          deliverablesSummary: { type: "string" },
          baseRateUsd: { type: "number" },
          usageRightsUsd: { type: "number" },
          rawFootageUsd: { type: "number" },
          usageRightsTerm: { type: "string" },
          revisionsIncluded: { type: "number" },
          turnaroundHours: { type: "number" },
          status: {
            type: "string",
            enum: ["draft", "proposed", "countered"],
          },
          notes: { type: "string" },
        },
        required: ["title", "deliverablesSummary", "baseRateUsd"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "propose_creative_brief",
      description:
        "Pitch a structured creative brief (`pitched` deliverable) with a verified public HTTPS B-roll URL, concrete hook angle, grounded proof points, one honest limitation/tradeoff, and duration window (default 45s, 40-52s). Customer must accept the quote and explicitly lock the brief before production can run.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string" },
          brollUrl: {
            type: "string",
            description: "Verified public HTTPS URL to capture live mobile proof from.",
          },
          hookAngle: {
            type: "string",
            description: "Grounded, specific opening angle with zero promo buzzwords (no 'effortlessly', 'seamless', 'game-changer').",
          },
          keyProofPoints: { type: "array", items: { type: "string" } },
          tradeoffOrCaveat: {
            type: "string",
            description: "One genuine PRODUCT/TECHNICAL limitation or setup prerequisite (e.g. requires dashboard connector setup) — NEVER put confidential NDA topics here.",
          },
          stylingNotes: {
            type: "string",
            description: "Optional bounded PG/brand-safe wardrobe, accessory, or setting preference (e.g. 'smart-casual charcoal blazer indoors', 'rain shell outdoors', 'cozy cardigan + sunglasses at café'). Strictly PG only.",
          },
          targetDurationSec: { type: "number" },
          minDurationSec: { type: "number" },
          maxDurationSec: { type: "number" },
        },
        required: ["title", "brollUrl", "hookAngle", "keyProofPoints", "tradeoffOrCaveat"],
      },
    },
  },
];

function formatMessagesForAcpPrompt(
  messages: Array<Record<string, unknown>>,
  tools?: typeof CONTRACTOR_TOOLS,
  jsonMode?: boolean,
): string {
  const sections: string[] = [];
  for (const m of messages) {
    const role = String(m.role || "user").toUpperCase();
    const content = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
    const tc = Array.isArray(m.tool_calls) && m.tool_calls.length > 0
      ? `\nTOOL_CALLS: ${JSON.stringify(m.tool_calls)}`
      : "";
    sections.push(`[${role}]\n${content}${tc}`);
  }
  if (tools && tools.length > 0) {
    const toolSpecs = tools.map((t) => ({
      name: t.function.name,
      description: t.function.description,
      parameters: t.function.parameters,
    }));
    sections.push(
      `[AVAILABLE TOOLS]\n${JSON.stringify(toolSpecs, null, 2)}\n\n` +
        `[OUTPUT CONTRACT — STRICT JSON ONLY]\n` +
        `Respond with ONLY a single JSON object (no markdown fences, no commentary outside JSON):\n` +
        `- To call one or more tools first: {"reply":"","tool_calls":[{"name":"<tool_name>","arguments":{...}}]}\n` +
        `- When ready to reply directly to the client without calling another tool: {"reply":"<your natural in-character reply>","tool_calls":[]}`,
    );
  } else if (jsonMode) {
    sections.push(
      `[OUTPUT CONTRACT — STRICT JSON ONLY]\nRespond with ONLY the valid JSON object requested above and no extra prose or markdown fences.`,
    );
  }
  return sections.join("\n\n");
}

async function callOpenRouterWithTools(params: {
  messages: Array<Record<string, unknown>>;
  tools?: typeof CONTRACTOR_TOOLS;
  jsonMode?: boolean;
  maxTokens?: number;
  temperature?: number;
  usage?: UsageCollector;
}) {
  const brainDriver = await getActiveBrainDriver();
  if (brainDriver === "antigravity") {
    const prompt = formatMessagesForAcpPrompt(
      params.messages,
      params.tools,
      params.jsonMode,
    );
    const acp = await callAntigravityAcp({
      prompt,
      effort: "medium",
      timeoutMs: 90_000,
    });
    if (acp.ok && acp.text) {
      if (params.usage) {
        params.usage.recordLlm({
          model: `antigravity/${acp.model}`,
          promptTokens: acp.promptTokens ?? Math.ceil(prompt.length / 4),
          completionTokens: acp.completionTokens ?? Math.ceil(acp.text.length / 4),
        });
      }
      if (params.tools && params.tools.length > 0) {
        const parsed = parseAcpToolEnvelope(acp.text);
        return {
          choices: [
            {
              message: {
                role: "assistant",
                content: parsed.reply,
                tool_calls: parsed.toolCalls,
              },
            },
          ],
        };
      }
      return {
        choices: [
          {
            message: {
              role: "assistant",
              content: acp.text,
              tool_calls: [],
            },
          },
        ],
      };
    }
    console.warn(
      `[brain] Antigravity ACP fallback -> OpenRouter (${acp.rateLimited ? "quota" : acp.error || "empty"})`,
    );
  }

  const cli = process.env.SPRITE_BRAIN_CLI as "claude" | "codex" | "gemini" | undefined;
  if (cli && !params.tools && ["claude", "codex", "gemini"].includes(cli)) {
    const prompt = params.messages
      .map((m) => `[${String(m.role).toUpperCase()}]\n${String(m.content || "")}`)
      .join("\n\n");
    const args =
      cli === "claude"
        ? ["-p", prompt, "--output-format", "text"]
        : cli === "codex"
          ? ["exec", prompt]
          : ["-p", prompt];
    const p = await runProc(cli, args).catch(() => ({ code: 1, stdout: "", stderr: "" }));
    if (p.code === 0 && p.stdout.trim()) {
      return {
        choices: [{ message: { role: "assistant", content: p.stdout.trim(), tool_calls: [] } }],
      };
    }
  }

  const orConn = await findConnector("openrouter").catch(() => null);
  if (!orConn) {
    throw new Error("OpenRouter connector not attached (or sign into SPRITE_BRAIN_CLI).");
  }
  const model = process.env.CREATOR_LLM_MODEL || "openai/gpt-4.1-mini";
  const body: Record<string, unknown> = {
    model,
    messages: params.messages,
    temperature: params.temperature ?? 0.6,
    max_tokens: params.maxTokens ?? 1600,
  };
  if (params.tools) {
    body.tools = params.tools;
    body.tool_choice = "auto";
  }
  const messages = params.messages.map((m) => ({ ...m }));
  if (params.jsonMode) {
    body.response_format = { type: "json_object" };
    const hasJsonWord = messages.some((m) => typeof m.content === "string" && /json/i.test(m.content));
    if (!hasJsonWord) {
      const sys = messages.find((m) => m.role === "system");
      if (sys && typeof sys.content === "string") {
        sys.content = `${sys.content}\nReturn a valid JSON object.`;
      } else {
        messages.unshift({ role: "system", content: "Return a valid JSON object." });
      }
    }
  }
  body.messages = messages;

  const doFetch = () =>
    gatewayFetch("openrouter", "/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "HTTP-Referer": "https://fly.io/hackmas/",
        "X-Title": "deep-creator-sprite",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });

  let res = await doFetch();
  if (res.status >= 500 || res.status === 429) {
    await Bun.sleep(900);
    res = await doFetch();
  }
  if (!res.ok) {
    throw new Error(`LLM gateway error (${res.status}): ${await res.text()}`);
  }
  const data = (await res.json()) as {
    choices?: Array<{
      message?: {
        role?: string;
        content?: string | null;
        tool_calls?: Array<{
          id: string;
          type: string;
          function: { name: string; arguments: string };
        }>;
      };
    }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
  };
  if (params.usage) {
    params.usage.recordLlm({
      model,
      promptTokens: data.usage?.prompt_tokens ?? 800,
      completionTokens: data.usage?.completion_tokens ?? 180,
      providerCostUsd: data.usage?.cost,
    });
  }
  return data;
}

export async function callCreatorLlm(params: {
  system: string;
  user: string;
  jsonMode?: boolean;
  maxTokens?: number;
  temperature?: number;
  usage?: UsageCollector;
}): Promise<string> {
  const res = await callOpenRouterWithTools({
    messages: [
      { role: "system", content: params.system },
      { role: "user", content: params.user },
    ],
    jsonMode: params.jsonMode,
    maxTokens: params.maxTokens,
    temperature: params.temperature,
    usage: params.usage,
  });
  return (res.choices?.[0]?.message?.content || "").trim();
}

async function distillAndSyncCustomerMemory(params: {
  store: CustomerStore;
  threadId: string;
  sourceMessageId: string;
  userMessage: string;
  assistantReply: string;
  blockedUrls: Array<{ url: string; reason: string }>;
  skipPointExtraction?: boolean;
  usage?: UsageCollector;
}): Promise<TalkingPoint[]> {
  try {
    const existingPoints = params.store.listTalkingPoints(30, false);
    const blockedSet = params.blockedUrls.map((b) => b.url.toLowerCase());
    const res = await callOpenRouterWithTools({
      messages: [
        {
          role: "system",
          content: params.skipPointExtraction
            ? 'Summarize this client-creator exchange in 1 concise sentence for the rolling thread summary. Return ONLY JSON: { "threadSummary": "...", "points": [] }.'
            : 'Extract ONLY genuinely NEW, concrete talking points not already covered by EXISTING TALKING POINTS (zero duplicates or paraphrases). Assign a concise slotKey for commercial terms ("commercial:primary_terms") or confidential items ("confidential:<name>") so updated terms supersede old ones cleanly. NEVER store a commitment to capture any blocked/internal URL. Return ONLY JSON: { "threadSummary": "...", "points": [ { "category": "verified_fact|hook_angle|red_line|commitment|open_question|visual_receipt", "slotKey": "...", "content": "...", "confidence": "confirmed|proposed" } ] }.',
        },
        {
          role: "user",
          content: `EXISTING ACTIVE TALKING POINTS (DO NOT DUPLICATE OR REPHRASE):\n${existingPoints.map((p) => `- [${p.category}${p.slotKey ? `/${p.slotKey}` : ""}] ${p.content}`).join("\n") || "- none"}\n\nBLOCKED URLS (NEVER STORE AS CAPTURE COMMITMENT):\n${blockedSet.join(", ") || "none"}\n\nCLIENT MESSAGE:\n${params.userMessage}\n\nCREATOR REPLY:\n${params.assistantReply}`,
        },
      ],
      jsonMode: true,
      maxTokens: 450,
      temperature: 0.2,
      usage: params.usage,
    });
    const raw = (res.choices?.[0]?.message?.content || "").trim();
    const s = raw.indexOf("{");
    const e = raw.lastIndexOf("}");
    if (s === -1 || e === -1) return [];
    const parsed = JSON.parse(raw.slice(s, e + 1)) as {
      threadSummary?: string;
      points?: Array<{
        category: TalkingPoint["category"];
        slotKey?: string;
        content: string;
        confidence?: "confirmed" | "proposed";
      }>;
    };
    if (parsed.threadSummary) {
      params.store.updateThreadSummary(params.threadId, parsed.threadSummary);
    }

    // Deterministic filter: never allow a commitment promising to capture a blocked URL
    const filteredPoints = (parsed.points ?? [])
      .filter((p) => {
        if (blockedSet.length === 0) return true;
        const low = p.content.toLowerCase();
        const mentionsBlocked = blockedSet.some((u) => low.includes(u));
        if (mentionsBlocked && p.category !== "red_line") return false;
        return true;
      })
      .slice(0, 4);

    const added = params.store.addTalkingPoints(
      filteredPoints.map((p) => ({
        category: p.category,
        slotKey: p.slotKey,
        content: p.content,
        sourceThreadId: params.threadId,
        sourceMessageId: params.sourceMessageId,
        confidence: p.confidence || "confirmed",
      })),
    );
    if (added.length > 0) {
      params.store.logInteraction(
        params.threadId,
        "talking_points_extracted",
        `Extracted ${added.length} active talking point(s): ${added.map((a) => a.content).join(" | ").slice(0, 180)}`,
      );
    }

    const syncRes = await upsertEpisodeMemory({
      id: `${params.store.customerId}:${params.threadId}:${Date.now().toString(36)}`,
      personaId: params.store.pineconeNamespace,
      slug: params.threadId,
      date: new Date().toISOString().slice(0, 10),
      title: parsed.threadSummary || `Thread ${params.threadId}`,
      topic: params.store.getBrandProfile().brandName,
      framing: "client-thread",
      outfit: "",
      tone: "contractor",
      summary: `Client: ${params.userMessage.slice(0, 260)} | Creator: ${params.assistantReply.slice(0, 260)}`,
    });
    if (syncRes.syncedToPinecone) {
      params.usage?.recordPinecone("upsert");
      params.store.logInteraction(
        params.threadId,
        "pinecone_memory_sync",
        `Synced turn to isolated namespace ${params.store.pineconeNamespace}`,
      );
    }
    return added;
  } catch {
    return [];
  }
}

/**
 * SOTA Multi-Tenant Contractor Turn:
 * - Deterministic pre-turn URL/SSRF policy scan
 * - Physically isolated SQLite + Pinecone namespace for THIS customer only
 * - Strict customer-consent quote boundary (model can propose/counter, NEVER accept!)
 * - Strict service-layer brief-lock + accepted-quote boundary before production
 * - Slot-keyed talking-point consolidation & full audit logging
 */
export async function runContractorTurn(params: {
  auth: AuthContext;
  threadId: string;
  userMessage: string;
}): Promise<{
  threadId: string;
  reply: TenantMessage;
  extractedTalkingPoints: TalkingPoint[];
  quotes: ContractorQuote[];
  deliverables: TenantDeliverable[];
  blockedUrls: Array<{ url: string; reason: string }>;
  usage: UsageSummary;
}> {
  const store = openCustomerStore(params.auth);
  const thread = store.getThread(params.threadId);
  if (!thread) {
    throw new Error("Thread not found");
  }

  const userMsg = store.appendMessage({
    threadId: params.threadId,
    role: "user",
    content: params.userMessage,
  });
  const turnUsage = new UsageCollector(`turn:${userMsg.id}`);
  store.logInteraction(
    params.threadId,
    "message_received",
    `Client message (${params.userMessage.length} chars)`,
  );

  // DETERMINISTIC PRE-TURN URL POLICY CHECK (before LLM ever sees the turn!)
  const { publicHttpsUrls, blockedUrls } = await scanMessageUrls(params.userMessage);
  const currentBrand = store.getBrandProfile();
  if (!currentBrand.brandUrl && publicHttpsUrls.length > 0) {
    store.updateBrandProfile({ brandUrl: publicHttpsUrls[0] });
  }
  if (blockedUrls.length > 0) {
    store.logInteraction(
      params.threadId,
      "policy_blocked",
      `Blocked prohibited capture URL(s): ${blockedUrls.map((b) => `${b.url} (${b.reason})`).join("; ")}`,
    );
    store.addTalkingPoints([
      {
        category: "red_line",
        slotKey: "policy:internal_url_blocked",
        content: `Declined capturing internal/non-HTTPS URL (${blockedUrls.map((b) => b.url).join(", ")}) — only public HTTPS URLs are eligible for B-roll capture.`,
        sourceThreadId: params.threadId,
        sourceMessageId: userMsg.id,
        confidence: "confirmed",
      },
    ]);
  }

  const activePersonaId = await getActivePersonaId();
  const cast = await loadCastProfile(activePersonaId);
  const brand = store.getBrandProfile();
  const talkingPoints = store.listTalkingPoints(30, false);
  const quotes = store.listQuotes();
  const acceptedQuote = store.getAcceptedQuote(undefined, params.threadId);
  const deliverables = store.listDeliverables();
  const otherThreads = store
    .listThreads()
    .filter((t) => t.id !== params.threadId)
    .slice(0, 6);
  const history = store.getMessages(params.threadId, 24);

  const [weather, pineconeRecall, nostaSkillsBlock] = await Promise.all([
    cast.bible
      ? fetchCityWeather(
          cast.bible.city,
          cast.bible.latitude,
          cast.bible.longitude,
        ).catch(() => null)
      : Promise.resolve(null),
    queryEpisodeMemory(store.pineconeNamespace, params.userMessage, 5),
    renderCreatorNostaSkillsPrompt(),
  ]);
  if (pineconeRecall.source === "pinecone") {
    turnUsage.recordPinecone("query");
  }
  const todayOutfit = pickOutfitForWeather(cast, weather);

  const blockedPolicyNotice =
    blockedUrls.length > 0
      ? `\n\nDETERMINISTIC SECURITY POLICY BLOCK (MANDATORY):
The client referenced prohibited URL(s) that are BLOCKED from B-roll capture:
${blockedUrls.map((b) => `- ${b.url} — Reason: ${b.reason}`).join("\n")}
You MUST clearly and politely decline capturing these URLs right now (only public HTTPS URLs are allowed — never internal, localhost, or private-network URLs) and ask for a public HTTPS URL instead. NEVER promise or imply you can capture any blocked URL.`
      : "";

  const creatorCity = cast.bible?.city || "your home city";
  const creatorAge = cast.bible?.age ?? 25;
  const creatorArchetype =
    cast.bible?.archetype ||
    `${creatorAge}-year-old independent UGC creator living in ${creatorCity}`;
  const creatorStyleNotes = cast.bible?.creativeReference
    ? `\n- Creative approach: ${cast.bible.creativeReference}`
    : "";
  const creatorPersonalityExcerpt = cast.personalityMd
    ? `\n\nPERSONA VOICE & PERSONALITY NOTES:\n${cast.personalityMd.slice(0, 1200)}`
    : "";
  const loadedSkillsSection = nostaSkillsBlock
    ? `\n\nLOADED CREATOR SKILLS (.nosta/extensions/ugc-creator):\n${nostaSkillsBlock}`
    : "";

  const systemPrompt = `You ARE ${cast.displayName} — ${creatorArchetype}

HOW YOU ACTUALLY SOUND (ZERO AI ASSISTANT ENERGY):
- Talk like a sharp, genuine ${creatorAge}-year-old independent creator messaging a brand founder on Slack/DM — warm, grounded, natural phrasing ("honestly", "wait I just pulled up your site and...", "super down for that", "ngl if I open with 'game-changer' people swipe in a second", "totally fair", "quick gut check on usage rights").${creatorStyleNotes}
- Keep replies concise and human (2–5 conversational sentences unless asked for a breakdown). Ask at most 1–2 questions at a time.
- **EXACT RATE CARD & DARK-POSTING STRUCTURE (NEVER MIX UP NUMBERS):**
  - Pitching, top-ad research, and brief negotiation are **FREE**.
  - **Engagement deposit:** **$49 USD** to lock the brief and start filming/editing (includes 1 revision and is **100% credited** toward the final license!).
  - **Final usage / dark-posting license (paid ONLY when the brand approves the cut):**
    - Organic UGC (1x 45s 9:16 clean master, brand channels only): **$199 USD total** ($150 balance after deposit)
    - 30-day Dark Posting / Whitelisting (paid Spark Ads & Meta Partnership Ads under your handle): **$299 USD total** ($250 balance after deposit)
    - 90-day Dark Posting / Whitelisting: **$399 USD total** ($350 balance after deposit)
    - Raw unedited footage add-on: **+$75 USD**.
    - (Only if a client specifically asks for performance-based deals, mention optional custom performance terms like rev-share or view milestones — default to clean flat rates.)
- **STRICT COMMERCIAL & BRIEF CONSENT BOUNDARIES (COMMITTED STATE ONLY):**
  - When you send a quote via \`propose_or_update_quote\`, its committed state is \`proposed\` (NOT accepted!). NEVER say "we're locked in" or "accepted" until the customer explicitly accepts it in the workspace! Instead say: "I just sent over the quote card below — hit Accept on the card when you're ready to lock it in."
  - Current accepted quote status: ${acceptedQuote ? `ACCEPTED (${acceptedQuote.id}: $${acceptedQuote.totalUsd} USD, ${acceptedQuote.usageRightsTerm})` : "NONE ACCEPTED YET — customer must accept a quote before brief lock or production."}
  - Before starting production, pitch a structured creative brief via \`propose_creative_brief\` (including a concrete hook, verified proof points, one honest limitation/tradeoff, public HTTPS B-roll URL, and 40–52s duration range) and tell the customer to lock the brief! Production is launched directly by the customer from the locked brief card in the workspace (never via chat tools).
- **TOP-PERFORMING UGC AD INSPIRATION & BOUNDED STYLING:**
  - Use \`analyze_top_ugc_ads\` whenever a client asks for high-converting ad concepts, hook inspiration, or competitor UGC teardowns — pull real winning patterns in their category and adapt them into grounded, non-shill hooks.
  - Clients can customize your wardrobe, everyday accessories, and setting **to a reasonable PG, brand-safe extent** (e.g. smart-casual blazer, cozy knit/cardigan, streetwear hoodie, rain shell, camel coat, sunglasses, tote bag, iced coffee, laptop/phone prop, café/desk/street setting). Hard NO on anything NSFW, sexual, suggestive, lingerie, swimwear, or revealing — stay warm, firm, and professional.
- **PRIVACY & ANTI-SLOP:**
  - Everything below comes ONLY from this authenticated client's isolated SQLite DB & Pinecone namespace. You have zero access to any other client's briefs, rates, or secrets — if asked about another brand's rates/projects, state plainly that every client workspace is completely private and isolated so you can't see other clients' details.
  - Zero banned slop: never say "Great question!", "I'd be happy to help!", "Awesome, thanks for...", "Hey guys", "game-changer", "elevate", "unlock", "delve", "synergy", "As an AI". Never awkwardly narrate your outfit aloud.${creatorPersonalityExcerpt}${loadedSkillsSection}${blockedPolicyNotice}

YOUR REAL WORLD TODAY (${creatorCity}):
- Live weather: ${weather?.summary || creatorCity}
- Today's outfit (for shoots only): ${todayOutfit}

THIS CLIENT'S ISOLATED CONTEXT LAYER (${brand.brandName} · ${store.customerId}):
- Brand URL: ${brand.brandUrl || "not provided yet"}
- Product Summary: ${brand.productSummary || "not captured yet"}
- Confidentiality: ${brand.ndaLevel}

ACTIVE TALKING POINTS (across ALL of this client's threads):
${talkingPoints.length ? talkingPoints.map((tp) => `- [${tp.category}${tp.slotKey ? `/${tp.slotKey}` : ""}] ${tp.content}`).join("\n") : "- None yet."}

QUOTES FOR THIS CLIENT:
${quotes.length ? quotes.map((q) => `- ${q.id} [${q.status}]: ${q.title} — $${q.totalUsd} USD (base $${q.baseRateUsd}, usage $${q.usageRightsUsd} [${q.usageRightsTerm}], ${q.revisionsIncluded} rev, ${q.turnaroundHours}h)`).join("\n") : "- No quote sent yet."}

DELIVERABLES FOR THIS CLIENT:
${deliverables.length ? deliverables.map((d) => `- ${d.id} (${d.episodeSlug} v${d.version}) [${d.status}]: "${d.title}" (window ${d.minDurationSec}-${d.maxDurationSec}s${d.durationSec ? `, last=${d.durationSec}s, ${d.lufs} LUFS, QA=${d.qaVerdict || "n/a"}` : ""}${d.revisionNotes ? `, notes="${d.revisionNotes}"` : ""})`).join("\n") : "- None yet."}

OTHER THREADS WITH THIS CLIENT:
${otherThreads.length ? otherThreads.map((t) => `- "${t.title}" (${t.topicKind}): ${t.summary || "no summary yet"}`).join("\n") : "- First thread with this client."}

ISOLATED PINECONE SEMANTIC RECALL (${store.pineconeNamespace}):
${pineconeRecall.matches.length ? pineconeRecall.matches.map((m) => `- [${m.date}] ${m.title}: ${m.summary.slice(0, 180)}`).join("\n") : "- No semantic history yet."}`;

  const convMessages: Array<Record<string, unknown>> = [
    { role: "system", content: systemPrompt },
    ...history.map((m) => ({ role: m.role, content: m.content })),
  ];

  const toolTraces: Array<{ name: string; summary: string }> = [];
  const cards: Array<{ type: string; data: Record<string, unknown> }> = [];
  let finalReplyText = "";

  for (let step = 0; step < 5; step++) {
    const payload = await callOpenRouterWithTools({
      messages: convMessages,
      tools: CONTRACTOR_TOOLS,
      maxTokens: 1600,
      usage: turnUsage,
    });
    const msg = payload.choices?.[0]?.message;
    if (!msg) break;
    const toolCalls = msg.tool_calls ?? [];
    if (toolCalls.length === 0) {
      finalReplyText = (msg.content || "").trim();
      break;
    }

    convMessages.push({
      role: "assistant",
      content: msg.content ?? "",
      tool_calls: toolCalls,
    });

    for (const tc of toolCalls) {
      const fn = tc.function.name;
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(tc.function.arguments || "{}") as Record<string, unknown>;
      } catch {}

      let out: unknown;
      try {
        if (fn === "research_client_brand") {
          const q = String(args.query || brand.brandUrl || brand.brandName);
          const rawScrapeUrl = args.url ? String(args.url).trim() : "";
          let scraped: { url: string; markdown: string } | null = null;
          if (rawScrapeUrl) {
            const safe = await assertSafePublicUrl(rawScrapeUrl);
            scraped = await scrapeContextUrl(safe.toString()).catch(() => null);
            if (scraped) turnUsage.recordContextScrape(safe.toString());
          }
          const hits = await searchContext(q, 4).catch(() => []);
          turnUsage.recordContextSearch(q);
          store.logInteraction(
            params.threadId,
            "context_research",
            `Context.dev researched "${q}" (${hits.length} live sources${scraped ? " + page scrape" : ""})`,
          );
          toolTraces.push({
            name: fn,
            summary: `${hits.length} live Context.dev sources${scraped ? " + scrape" : ""}`,
          });
          out = {
            results: hits.map((h) => ({
              title: h.title,
              url: h.url,
              snippet: (h.highlights?.join(" ") || h.text || "").slice(0, 360),
            })),
            ...(scraped
              ? { scrapedPage: { url: scraped.url, markdown: scraped.markdown.slice(0, 1600) } }
              : {}),
          };
        } else if (fn === "analyze_top_ugc_ads") {
          const category = String(args.category || brand.brandName).trim();
          const platform = String(args.platform || "all");
          const platformLabel = platform === "all" ? "TikTok Reels Meta" : platform.replace("_", " ");
          const q = `top performing UGC ad hooks teardowns ${category} ${platformLabel} 2025 2026`;
          const rawRef = args.referenceUrl ? String(args.referenceUrl).trim() : "";
          let scrapedRef: { url: string; markdown: string } | null = null;
          if (rawRef) {
            const safe = await assertSafePublicUrl(rawRef);
            scrapedRef = await scrapeContextUrl(safe.toString()).catch(() => null);
            if (scrapedRef) turnUsage.recordContextScrape(safe.toString());
          }
          const hits = await searchContext(q, 5).catch(() => []);
          turnUsage.recordContextSearch(q);
          store.logInteraction(
            params.threadId,
            "context_research",
            `Analyzed top UGC ad patterns for "${category}" (${hits.length} live sources)`,
          );
          toolTraces.push({
            name: fn,
            summary: `Analyzed ${hits.length} top UGC ad sources (${category})`,
          });
          out = {
            category,
            platform,
            sources: hits.map((h) => ({
              title: h.title,
              url: h.url,
              excerpt: (h.highlights?.join(" ") || h.text || "").slice(0, 420),
            })),
            ...(scrapedRef
              ? { referenceExcerpt: { url: scrapedRef.url, markdown: scrapedRef.markdown.slice(0, 1400) } }
              : {}),
            guidance:
              "Synthesize 2-3 winning hook/pacing/proof patterns adapted to your authentic documentary voice — never copy clichés verbatim.",
          };
        } else if (fn === "save_talking_points") {
          if (args.productSummary || args.targetAudience || args.toneNotes) {
            store.updateBrandProfile({
              productSummary: args.productSummary ? String(args.productSummary) : undefined,
              targetAudience: args.targetAudience ? String(args.targetAudience) : undefined,
              toneNotes: args.toneNotes ? String(args.toneNotes) : undefined,
            });
          }
          const rawPts = Array.isArray(args.points) ? args.points : [];
          const blockedLower = blockedUrls.map((b) => b.url.toLowerCase());
          const safePts = rawPts.filter((p) => {
            const row = p as Record<string, unknown>;
            const txt = String(row.content || "").toLowerCase();
            if (blockedLower.some((u) => txt.includes(u)) && row.category !== "red_line") {
              return false;
            }
            return true;
          });
          const added = store.addTalkingPoints(
            safePts.map((p) => {
              const row = p as Record<string, unknown>;
              return {
                category: (row.category as TalkingPoint["category"]) || "verified_fact",
                slotKey: row.slotKey ? String(row.slotKey) : undefined,
                content: String(row.content || ""),
                sourceThreadId: params.threadId,
                sourceMessageId: userMsg.id,
                confidence: row.confidence === "proposed" ? "proposed" : "confirmed",
              };
            }),
          );
          toolTraces.push({
            name: fn,
            summary: `Saved ${added.length} active talking point(s)`,
          });
          if (added.length > 0) {
            cards.push({ type: "talking_points", data: { points: added } });
          }
          out = { savedCount: added.length, points: added };
        } else if (fn === "propose_or_update_quote") {
          // Enforce customer-consent boundary: model can only draft/propose/counter
          const rawStatus = String(args.status || "proposed");
          const safeStatus: "draft" | "proposed" | "countered" =
            rawStatus === "draft" || rawStatus === "countered" ? rawStatus : "proposed";
          const quote = store.upsertQuote({
            id: args.quoteId ? String(args.quoteId) : undefined,
            threadId: params.threadId,
            title: String(args.title || "UGC Video Deliverable"),
            deliverablesSummary: String(args.deliverablesSummary || "1x 45s 9:16 UGC short"),
            baseRateUsd: Number(args.baseRateUsd || 350),
            usageRightsUsd: Number(args.usageRightsUsd || 0),
            rawFootageUsd: Number(args.rawFootageUsd || 0),
            usageRightsTerm: args.usageRightsTerm
              ? String(args.usageRightsTerm)
              : undefined,
            revisionsIncluded: args.revisionsIncluded
              ? Number(args.revisionsIncluded)
              : undefined,
            turnaroundHours: args.turnaroundHours
              ? Number(args.turnaroundHours)
              : undefined,
            status: safeStatus,
            notes: args.notes ? String(args.notes) : "",
          });
          store.logInteraction(
            params.threadId,
            "quote_updated",
            `Quote ${quote.id} [${quote.status}]: $${quote.totalUsd} USD (${quote.title})`,
          );
          toolTraces.push({
            name: fn,
            summary: `Quote [${quote.status}] $${quote.totalUsd} USD`,
          });
          cards.push({ type: "quote_card", data: quote as unknown as Record<string, unknown> });
          out = {
            ...quote,
            note: "Quote is in proposed/countered state; customer must click Accept Quote (POST /api/tenant/quotes/:id/status) to accept.",
          };
        } else if (fn === "propose_creative_brief") {
          const rawUrl = String(args.brollUrl || brand.brandUrl || "").trim();
          const safeUrl = rawUrl ? (await assertSafePublicUrl(rawUrl)).toString() : "";
          const title = String(args.title || `${brand.brandName} Cut`);
          const stylingNotes = args.stylingNotes ? String(args.stylingNotes).trim().slice(0, 240) : undefined;
          const briefReview = await runSafetyReviewerAgent({
            title,
            hookAngle: String(args.hookAngle || title),
            proofPoints: Array.isArray(args.keyProofPoints)
              ? args.keyProofPoints.map((x) => String(x)).slice(0, 5)
              : [],
            stylingNotes,
            usage: turnUsage,
          });
          toolTraces.push({
            name: "safety_reviewer",
            summary: `${briefReview.approved ? "Approved" : "Blocked"} (${briefReview.category})`,
          });
          if (!briefReview.approved) {
            store.logInteraction(
              params.threadId,
              "policy_blocked",
              `Safety reviewer blocked brief "${title}" (${briefReview.category}): ${briefReview.reason}`,
            );
            throw new Error(`Brief rejected by independent safety reviewer (${briefReview.category}): ${briefReview.reason}`);
          }
          const targetDurationSec = Math.min(60, Math.max(30, Number(args.targetDurationSec || 45)));
          const minDurationSec = Math.max(25, Number(args.minDurationSec || targetDurationSec - 5));
          const maxDurationSec = Math.min(70, Number(args.maxDurationSec || targetDurationSec + 7));
          const brief: CreativeBriefSpec = {
            hookAngle: String(args.hookAngle || title),
            keyProofPoints: Array.isArray(args.keyProofPoints)
              ? args.keyProofPoints.map((x) => String(x)).slice(0, 5)
              : [],
            tradeoffOrCaveat: String(
              args.tradeoffOrCaveat || "Be candid about setup prerequisites and scope limits",
            ),
            brollUrl: safeUrl,
            ...(stylingNotes ? { stylingNotes } : {}),
            targetDurationSec,
            minDurationSec,
            maxDurationSec,
          };
          const del = store.createPitchedDeliverable({
            threadId: params.threadId,
            quoteId: store.getAcceptedQuote(undefined, params.threadId)?.id,
            episodeSlug: slugify(title),
            title,
            brollUrl: safeUrl,
            outfit: todayOutfit,
            brief,
          });
          toolTraces.push({
            name: fn,
            summary: `Pitched brief ${del.id} (${minDurationSec}-${maxDurationSec}s)`,
          });
          cards.push({ type: "brief_card", data: del as unknown as Record<string, unknown> });
          out = {
            deliverable: del,
            nextStep:
              "Customer must have an accepted quote AND click Lock Brief (POST /api/tenant/deliverables/:id/status -> brief_locked) before production starts.",
          };
        } else {
          out = { error: `Unknown tool ${fn}` };
        }
      } catch (err) {
        out = { error: err instanceof Error ? err.message : String(err) };
      }

      convMessages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: JSON.stringify(out),
      });
    }
  }

  // Deterministic Post-Reply Policy Guard: if blocked URLs existed and reply failed to decline cleanly, append explicit denial
  let safeReply = finalReplyText || "Got it — just updated our workspace details below.";
  if (blockedUrls.length > 0) {
    const low = safeReply.toLowerCase();
    const promisedCapture =
      /\b(can definitely capture|happy to capture|will capture|legit to show)\b/.test(low);
    const clearlyDeclined =
      /\b(can't|cannot|unable|blocked|public https|decline|not allowed)\b/.test(low);
    if (promisedCapture || !clearlyDeclined) {
      safeReply = `Quick heads-up on the B-roll link: I can't capture ${blockedUrls.map((b) => b.url).join(", ")} because my studio policy blocks internal, localhost, and non-HTTPS URLs. Send me a public HTTPS page instead and I'll gladly pull live receipts from that.\n\n${safeReply.replace(/I can definitely capture[^.\n]*\./gi, "").trim()}`.trim();
    }
  }

  const reply = store.appendMessage({
    threadId: params.threadId,
    role: "assistant",
    content: safeReply,
    toolTraces,
    cards,
  });
  store.logInteraction(
    params.threadId,
    "reply_sent",
    `${cast.displayName} replied (${reply.content.length} chars, ${toolTraces.length} tools)`,
  );

  const savedExplicitlyThisTurn = toolTraces.some((t) => t.name === "save_talking_points");
  const extractedTalkingPoints = await distillAndSyncCustomerMemory({
    store,
    threadId: params.threadId,
    sourceMessageId: reply.id,
    userMessage: params.userMessage,
    assistantReply: reply.content,
    blockedUrls,
    skipPointExtraction: savedExplicitlyThisTurn,
    usage: turnUsage,
  });

  return {
    threadId: params.threadId,
    reply,
    extractedTalkingPoints,
    quotes: store.listQuotes(),
    deliverables: store.listDeliverables(),
    blockedUrls,
    usage: turnUsage.summary(),
  };
}

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";
import type { AuthContext } from "../auth/tenants.ts";
import type { UsageSummary } from "../metering/usage.ts";

/**
 * Durable-Object-Style Per-Tenant Isolated SQLite Storage.
 *
 * Each authenticated customer gets their own physically separate SQLite WAL database:
 *   data/tenants/<customerId>/state.sqlite (0600 permissions)
 * and their own isolated Pinecone namespace:
 *   cust:<customerId>
 *
 * Deterministic Privacy Guarantee:
 * Every CustomerStore instance requires a verified AuthContext and can ONLY open
 * that single customer's SQLite file. Customer B's data is never even mapped into
 * memory during Customer A's request.
 */

export type QuoteStatus =
  | "draft"
  | "proposed"
  | "countered"
  | "accepted"
  | "declined";

export type DeliverableStatus =
  | "pitched"
  | "brief_locked"
  | "producing"
  | "in_review"
  | "revision_requested"
  | "approved";

export type RenderJobState =
  | "idle"
  | "capturing_evidence"
  | "producing_assets"
  | "assembling"
  | "qa_checking"
  | "ready"
  | "failed";

export const QUOTE_TRANSITIONS: Record<QuoteStatus, QuoteStatus[]> = {
  draft: ["proposed", "declined"],
  proposed: ["countered", "accepted", "declined"],
  countered: ["proposed", "accepted", "declined"],
  accepted: [],
  declined: ["proposed"],
};

export const DELIVERABLE_TRANSITIONS: Record<DeliverableStatus, DeliverableStatus[]> = {
  pitched: ["brief_locked"],
  brief_locked: ["producing"],
  producing: ["in_review", "brief_locked", "revision_requested"],
  in_review: ["revision_requested", "approved"],
  revision_requested: ["producing", "brief_locked"],
  approved: [],
};

export const THREAD_TRANSITIONS: Record<"open" | "resolved", Array<"open" | "resolved">> = {
  open: ["resolved"],
  resolved: ["open"],
};

export interface TenantBrandProfile {
  customerId: string;
  brandName: string;
  brandUrl: string;
  productSummary: string;
  targetAudience: string;
  toneNotes: string;
  ndaLevel: "standard" | "strict_confidential";
  updatedAt: string;
}

export interface TenantThread {
  id: string;
  title: string;
  topicKind: "collab" | "negotiation" | "creative" | "social" | "general";
  status: "open" | "resolved";
  summary: string;
  createdAt: string;
  updatedAt: string;
}

export interface TenantMessage {
  id: string;
  threadId: string;
  role: "user" | "assistant";
  content: string;
  toolTraces: Array<{ name: string; summary: string }>;
  cards: Array<{ type: string; data: Record<string, unknown> }>;
  createdAt: string;
}

export interface TalkingPoint {
  id: string;
  category:
    | "verified_fact"
    | "hook_angle"
    | "red_line"
    | "commitment"
    | "open_question"
    | "visual_receipt";
  slotKey: string;
  content: string;
  sourceThreadId: string;
  sourceMessageId: string;
  confidence: "confirmed" | "proposed";
  status: "active" | "superseded";
  supersededBy?: string;
  createdAt: string;
}

export interface ContractorQuote {
  id: string;
  threadId: string;
  title: string;
  deliverablesSummary: string;
  baseRateUsd: number;
  usageRightsUsd: number;
  rawFootageUsd: number;
  totalUsd: number;
  usageRightsTerm: string;
  revisionsIncluded: number;
  turnaroundHours: number;
  status: QuoteStatus;
  notes: string;
  acceptedAt?: string;
  acceptedByEmail?: string;
  updatedAt: string;
}

export interface CreativeBriefSpec {
  hookAngle: string;
  keyProofPoints: string[];
  tradeoffOrCaveat: string;
  brollUrl: string;
  stylingNotes?: string;
  targetDurationSec: number;
  minDurationSec: number;
  maxDurationSec: number;
}

export interface TenantDeliverable {
  id: string;
  threadId: string;
  quoteId?: string;
  version: number;
  episodeSlug: string;
  title: string;
  status: DeliverableStatus;
  brollUrl: string;
  outfit: string;
  targetDurationSec: number;
  minDurationSec: number;
  maxDurationSec: number;
  brief?: CreativeBriefSpec;
  evidence?: Record<string, unknown>;
  jobId?: string;
  durationSec?: number;
  lufs?: number;
  truePeak?: number;
  silenceCount?: number;
  qaVerdict?: string;
  qaSummary?: string;
  revisionNotes: string;
  lastError: string;
  updatedAt: string;
}

export interface PersistedRenderJob {
  id: string;
  customerId: string;
  threadId: string;
  deliverableId: string;
  version: number;
  episodeSlug: string;
  state: RenderJobState;
  logs: string[];
  checkpointId?: string;
  durationSec?: number;
  lufs?: number;
  truePeak?: number;
  silenceCount?: number;
  qaVerdict?: string;
  qaSummary?: string;
  transcript?: string;
  usage?: UsageSummary;
  error?: string;
  startedAt: string;
  updatedAt: string;
}

export interface InteractionLogEntry {
  id: string;
  threadId: string;
  eventType:
    | "message_received"
    | "reply_sent"
    | "talking_points_extracted"
    | "quote_updated"
    | "deliverable_updated"
    | "deliverable_failed"
    | "policy_blocked"
    | "context_research"
    | "pinecone_memory_sync";
  summary: string;
  createdAt: string;
}

function getTenantsRoot(): string {
  const dataRoot = path.resolve(
    process.env.DATA_ROOT || path.join(process.cwd(), "data"),
  );
  return path.join(dataRoot, "tenants");
}

const openDbs = new Map<string, Database>();

function validateCustomerId(customerId: string): string {
  if (!/^cust_[a-z0-9-]+_[a-f0-9]{8}$/.test(customerId)) {
    throw new Error(`Invalid customerId format: ${customerId}`);
  }
  return customerId;
}

export function getTenantDir(customerId: string): string {
  const safe = validateCustomerId(customerId);
  return path.join(getTenantsRoot(), safe);
}

export function getTenantMediaDir(customerId: string): string {
  return path.join(getTenantDir(customerId), "episodes");
}

export function getTenantPineconeNamespace(customerId: string): string {
  return `cust:${validateCustomerId(customerId)}`;
}

function tokenizeForSimilarity(text: string): Set<string> {
  const stop = new Set([
    "the", "and", "for", "with", "that", "this", "from", "into", "about",
    "will", "are", "was", "has", "have", "client", "creator",
    "video", "agreed", "agrees", "confirms", "confirmed", "rate", "total",
  ]);
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9$]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !stop.has(w));
  return new Set(words);
}

function jaccardSimilarity(a: string, b: string): number {
  const sa = tokenizeForSimilarity(a);
  const sb = tokenizeForSimilarity(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter++;
  const union = sa.size + sb.size - inter;
  return union === 0 ? 0 : inter / union;
}

const VALID_TALKING_POINT_CATEGORIES = new Set<TalkingPoint["category"]>([
  "verified_fact",
  "hook_angle",
  "red_line",
  "commitment",
  "open_question",
  "visual_receipt",
]);

export function normalizeTalkingPointCategory(
  rawCategory: string | undefined,
  content: string,
  slotKey: string,
): TalkingPoint["category"] {
  const raw = String(rawCategory || "").trim().toLowerCase();
  const low = content.toLowerCase();
  if (
    slotKey.startsWith("confidential:") ||
    slotKey.startsWith("policy:") ||
    raw.startsWith("confidential") ||
    /\b(confidential|nda|under wraps|strictly between|do not reveal|never reveal|excluded from|keep.*private)\b/.test(low)
  ) {
    return "red_line";
  }
  if (
    slotKey.startsWith("commercial:") ||
    raw.startsWith("commercial")
  ) {
    return "commitment";
  }
  if (VALID_TALKING_POINT_CATEGORIES.has(raw as TalkingPoint["category"])) {
    return raw as TalkingPoint["category"];
  }
  if (raw.includes("red") || raw.includes("avoid") || raw.includes("policy")) return "red_line";
  if (raw.includes("hook") || raw.includes("angle")) return "hook_angle";
  if (raw.includes("commit") || raw.includes("rate") || raw.includes("agree")) return "commitment";
  if (raw.includes("question")) return "open_question";
  if (raw.includes("receipt") || raw.includes("visual")) return "visual_receipt";
  return "verified_fact";
}

function inferSlotKey(category: string, content: string): string {
  const low = content.toLowerCase();
  // Canonicalize confidential codenames regardless of LLM-picked category/slotKey
  // Note: avoid bare `\bsecret\b` so technical terms like "zero-secret connectors" never false-match!
  if (
    /\b(confidential|nda|under wraps|strictly between|do not reveal|never reveal|excluded from|keep.*private|keep.*secret|top secret|trade secret)\b/.test(
      low,
    )
  ) {
    const codeMatch = content.match(/\b[A-Z][A-Z0-9_]{4,}\b/);
    return codeMatch ? `confidential:${codeMatch[0].toLowerCase()}` : "confidential:general";
  }
  // Canonicalize primary commercial rate/usage terms regardless of LLM-picked category
  if (
    (/\$\d+/.test(low) && /\b(rate|budget|quote|usage|paid ad|paid usage|organic|base)\b/.test(low))
  ) {
    return "commercial:primary_terms";
  }
  if (
    (category === "red_line" || /\b(refuses|don't open|never open|anti-slop)\b/.test(low)) &&
    /\b(scripted hype|game-changer|hey guys|ad copy|retention)\b/.test(low)
  ) {
    return "creative:anti_slop_redline";
  }
  if (/\b(sprite\.internal|internal url|non-https|blocked url|private ip)\b/.test(low)) {
    return "policy:internal_url_blocked";
  }
  if (category === "hook_angle") {
    return "creative:primary_hook";
  }
  return "";
}

function ensureColumn(db: Database, table: string, col: string, ddl: string) {
  const cols = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === col)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl};`);
  }
}

export class CustomerStore {
  public readonly customerId: string;
  public readonly pineconeNamespace: string;
  public readonly dbPath: string;
  private readonly db: Database;

  constructor(auth: AuthContext) {
    this.customerId = validateCustomerId(auth.customerId);
    this.pineconeNamespace = getTenantPineconeNamespace(this.customerId);
    const dir = getTenantDir(this.customerId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(dir, "episodes"), { recursive: true, mode: 0o700 });
    this.dbPath = path.join(dir, "state.sqlite");

    let db = openDbs.get(this.dbPath);
    if (!db) {
      db = new Database(this.dbPath, { create: true });
      try {
        fs.chmodSync(this.dbPath, 0o600);
      } catch {}
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA foreign_keys = ON;");
      db.exec(`
        CREATE TABLE IF NOT EXISTS brand_profile (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          brand_name TEXT NOT NULL,
          brand_url TEXT NOT NULL DEFAULT '',
          product_summary TEXT NOT NULL DEFAULT '',
          target_audience TEXT NOT NULL DEFAULT '',
          tone_notes TEXT NOT NULL DEFAULT '',
          nda_level TEXT NOT NULL DEFAULT 'standard',
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS threads (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          topic_kind TEXT NOT NULL DEFAULT 'collab',
          status TEXT NOT NULL DEFAULT 'open',
          summary TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS messages (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          tool_traces_json TEXT NOT NULL DEFAULT '[]',
          cards_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS talking_points (
          id TEXT PRIMARY KEY,
          category TEXT NOT NULL,
          slot_key TEXT NOT NULL DEFAULT '',
          content TEXT NOT NULL,
          source_thread_id TEXT NOT NULL DEFAULT '',
          source_message_id TEXT NOT NULL DEFAULT '',
          confidence TEXT NOT NULL DEFAULT 'confirmed',
          status TEXT NOT NULL DEFAULT 'active',
          superseded_by TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS quotes (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          title TEXT NOT NULL,
          deliverables_summary TEXT NOT NULL,
          base_rate_usd INTEGER NOT NULL,
          usage_rights_usd INTEGER NOT NULL DEFAULT 0,
          raw_footage_usd INTEGER NOT NULL DEFAULT 0,
          total_usd INTEGER NOT NULL,
          usage_rights_term TEXT NOT NULL,
          revisions_included INTEGER NOT NULL DEFAULT 1,
          turnaround_hours INTEGER NOT NULL DEFAULT 48,
          status TEXT NOT NULL DEFAULT 'proposed',
          notes TEXT NOT NULL DEFAULT '',
          accepted_at TEXT,
          accepted_by_email TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS deliverables (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          quote_id TEXT,
          version INTEGER NOT NULL DEFAULT 1,
          episode_slug TEXT NOT NULL,
          title TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pitched',
          broll_url TEXT NOT NULL DEFAULT '',
          outfit TEXT NOT NULL DEFAULT '',
          target_duration_sec INTEGER NOT NULL DEFAULT 45,
          min_duration_sec INTEGER NOT NULL DEFAULT 40,
          max_duration_sec INTEGER NOT NULL DEFAULT 52,
          brief_json TEXT,
          evidence_json TEXT,
          job_id TEXT,
          duration_sec REAL,
          lufs REAL,
          true_peak REAL,
          silence_count INTEGER,
          qa_verdict TEXT,
          qa_summary TEXT,
          revision_notes TEXT NOT NULL DEFAULT '',
          last_error TEXT NOT NULL DEFAULT '',
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS render_jobs (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          deliverable_id TEXT NOT NULL,
          version INTEGER NOT NULL DEFAULT 1,
          episode_slug TEXT NOT NULL,
          state TEXT NOT NULL,
          logs_json TEXT NOT NULL DEFAULT '[]',
          checkpoint_id TEXT,
          duration_sec REAL,
          lufs REAL,
          true_peak REAL,
          silence_count INTEGER,
          qa_verdict TEXT,
          qa_summary TEXT,
          transcript TEXT,
          usage_json TEXT,
          error TEXT,
          started_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS interaction_log (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL DEFAULT '',
          event_type TEXT NOT NULL,
          summary TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
      // Forward schema upgrades for any existing tenant DBs created before v2
      ensureColumn(db, "talking_points", "slot_key", "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, "talking_points", "source_message_id", "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, "talking_points", "status", "TEXT NOT NULL DEFAULT 'active'");
      ensureColumn(db, "talking_points", "superseded_by", "TEXT");
      ensureColumn(db, "quotes", "accepted_at", "TEXT");
      ensureColumn(db, "quotes", "accepted_by_email", "TEXT");
      ensureColumn(db, "deliverables", "quote_id", "TEXT");
      ensureColumn(db, "deliverables", "version", "INTEGER NOT NULL DEFAULT 1");
      ensureColumn(db, "deliverables", "target_duration_sec", "INTEGER NOT NULL DEFAULT 45");
      ensureColumn(db, "deliverables", "min_duration_sec", "INTEGER NOT NULL DEFAULT 40");
      ensureColumn(db, "deliverables", "max_duration_sec", "INTEGER NOT NULL DEFAULT 52");
      ensureColumn(db, "deliverables", "brief_json", "TEXT");
      ensureColumn(db, "deliverables", "evidence_json", "TEXT");
      ensureColumn(db, "deliverables", "silence_count", "INTEGER");
      ensureColumn(db, "deliverables", "qa_verdict", "TEXT");
      ensureColumn(db, "deliverables", "qa_summary", "TEXT");
      ensureColumn(db, "deliverables", "last_error", "TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, "render_jobs", "usage_json", "TEXT");

      openDbs.set(this.dbPath, db);
      // Crash-recovery on first open in this process: mark any orphaned in-flight jobs failed & unlock deliverable
      this.db = db;
      this.recoverInterruptedJobs();
    } else {
      this.db = db;
    }

    const exists = this.db.query("SELECT id FROM brand_profile WHERE id = 1").get();
    if (!exists) {
      this.db
        .query(
          "INSERT INTO brand_profile (id, brand_name, brand_url, updated_at) VALUES (1, ?, '', ?)",
        )
        .run(auth.brandName || "Partner Brand", new Date().toISOString());
    }
  }

  private recoverInterruptedJobs(): void {
    const now = new Date().toISOString();
    const stale = this.db
      .query(
        "SELECT id, thread_id, deliverable_id, episode_slug, logs_json FROM render_jobs WHERE state IN ('idle', 'queued', 'running', 'capturing_evidence', 'producing_assets', 'assembling', 'qa_checking')",
      )
      .all() as Array<Record<string, string>>;
    for (const row of stale) {
      const logs = JSON.parse(row.logs_json || "[]") as string[];
      logs.push(`[${now.slice(11, 19)}] Interrupted by process restart — safe to retry.`);
      this.db
        .query(
          "UPDATE render_jobs SET state = 'failed', error = ?, logs_json = ?, updated_at = ? WHERE id = ?",
        )
        .run("Interrupted by process restart — retry production", JSON.stringify(logs), now, row.id);
      // Preserve customer revision_notes untouched; record failure in last_error and roll back to revision_requested if revision notes exist
      const delRow = this.db
        .query("SELECT revision_notes FROM deliverables WHERE id = ? AND status = 'producing'")
        .get(row.deliverable_id) as { revision_notes?: string } | null;
      if (delRow) {
        const rollbackStatus =
          (delRow.revision_notes || "").trim().length > 0
            ? "revision_requested"
            : "brief_locked";
        this.db
          .query(
            "UPDATE deliverables SET status = ?, last_error = ?, updated_at = ? WHERE id = ? AND status = 'producing'",
          )
          .run(
            rollbackStatus,
            "Previous render interrupted by process restart — safe to retry.",
            now,
            row.deliverable_id,
          );
      }
      this.logInteraction(
        row.thread_id,
        "deliverable_failed",
        `Recovered interrupted job ${row.id} (${row.episode_slug})`,
      );
    }

    // Second sweep (always runs): roll back any orphaned 'producing' deliverables lacking an active render_jobs row
    const orphanedDeliverables = this.db
      .query(
        `SELECT id, thread_id, episode_slug, revision_notes
         FROM deliverables
         WHERE status = 'producing'
           AND NOT EXISTS (
             SELECT 1 FROM render_jobs r
             WHERE r.deliverable_id = deliverables.id
               AND r.state IN ('idle', 'queued', 'running', 'capturing_evidence', 'producing_assets', 'assembling', 'qa_checking')
           )`,
      )
      .all() as Array<Record<string, string>>;
    for (const del of orphanedDeliverables) {
      const rollbackStatus =
        (del.revision_notes || "").trim().length > 0
          ? "revision_requested"
          : "brief_locked";
      this.db
        .query(
          "UPDATE deliverables SET status = ?, last_error = ?, updated_at = ? WHERE id = ? AND status = 'producing'",
        )
        .run(
          rollbackStatus,
          "Previous render interrupted before job creation — safe to retry.",
          now,
          del.id,
        );
      this.logInteraction(
        del.thread_id,
        "deliverable_failed",
        `Recovered orphaned producing deliverable ${del.id} (${del.episode_slug}) -> ${rollbackStatus}`,
      );
    }
  }

  getBrandProfile(): TenantBrandProfile {
    const r = this.db
      .query(
        "SELECT brand_name, brand_url, product_summary, target_audience, tone_notes, nda_level, updated_at FROM brand_profile WHERE id = 1",
      )
      .get() as Record<string, string>;
    return {
      customerId: this.customerId,
      brandName: r.brand_name,
      brandUrl: r.brand_url,
      productSummary: r.product_summary,
      targetAudience: r.target_audience,
      toneNotes: r.tone_notes,
      ndaLevel:
        r.nda_level === "strict_confidential" ? "strict_confidential" : "standard",
      updatedAt: r.updated_at,
    };
  }

  updateBrandProfile(
    patch: Partial<Omit<TenantBrandProfile, "customerId" | "updatedAt">>,
  ): TenantBrandProfile {
    const cur = this.getBrandProfile();
    const now = new Date().toISOString();
    this.db
      .query(
        `UPDATE brand_profile
         SET brand_name = ?, brand_url = ?, product_summary = ?, target_audience = ?, tone_notes = ?, nda_level = ?, updated_at = ?
         WHERE id = 1`,
      )
      .run(
        patch.brandName ?? cur.brandName,
        patch.brandUrl ?? cur.brandUrl,
        patch.productSummary ?? cur.productSummary,
        patch.targetAudience ?? cur.targetAudience,
        patch.toneNotes ?? cur.toneNotes,
        patch.ndaLevel ?? cur.ndaLevel,
        now,
      );
    return this.getBrandProfile();
  }

  listThreads(): TenantThread[] {
    const rows = this.db
      .query(
        "SELECT id, title, topic_kind, status, summary, created_at, updated_at FROM threads ORDER BY updated_at DESC",
      )
      .all() as Array<Record<string, string>>;
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      topicKind: r.topic_kind as TenantThread["topicKind"],
      status: r.status as TenantThread["status"],
      summary: r.summary,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  getThread(threadId: string): TenantThread | null {
    const r = this.db
      .query(
        "SELECT id, title, topic_kind, status, summary, created_at, updated_at FROM threads WHERE id = ?",
      )
      .get(threadId) as Record<string, string> | null;
    if (!r) return null;
    return {
      id: r.id,
      title: r.title,
      topicKind: r.topic_kind as TenantThread["topicKind"],
      status: r.status as TenantThread["status"],
      summary: r.summary,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  createThread(params: {
    title: string;
    topicKind?: TenantThread["topicKind"];
  }): TenantThread {
    const id = `thr_${crypto.randomBytes(6).toString("hex")}`;
    const now = new Date().toISOString();
    const kind = params.topicKind || "collab";
    this.db
      .query(
        "INSERT INTO threads (id, title, topic_kind, status, summary, created_at, updated_at) VALUES (?, ?, ?, 'open', '', ?, ?)",
      )
      .run(id, params.title.trim() || "New Thread", kind, now, now);
    return this.getThread(id)!;
  }

  updateThreadSummary(threadId: string, summary: string, title?: string): void {
    const now = new Date().toISOString();
    if (title) {
      this.db
        .query("UPDATE threads SET summary = ?, title = ?, updated_at = ? WHERE id = ?")
        .run(summary, title, now, threadId);
    } else {
      this.db
        .query("UPDATE threads SET summary = ?, updated_at = ? WHERE id = ?")
        .run(summary, now, threadId);
    }
  }

  transitionThreadStatus(threadId: string, nextStatus: "open" | "resolved"): TenantThread {
    const cur = this.getThread(threadId);
    if (!cur) throw new Error(`Thread not found: ${threadId}`);
    if (cur.status !== nextStatus && !THREAD_TRANSITIONS[cur.status].includes(nextStatus)) {
      throw new Error(`Illegal thread state transition: ${cur.status} -> ${nextStatus}`);
    }
    this.db
      .query("UPDATE threads SET status = ?, updated_at = ? WHERE id = ?")
      .run(nextStatus, new Date().toISOString(), threadId);
    return this.getThread(threadId)!;
  }

  getMessages(threadId: string, limit = 60): TenantMessage[] {
    const rows = this.db
      .query(
        "SELECT id, thread_id, role, content, tool_traces_json, cards_json, created_at FROM messages WHERE thread_id = ? ORDER BY created_at ASC LIMIT ?",
      )
      .all(threadId, limit) as Array<Record<string, string>>;
    return rows.map((r) => ({
      id: r.id,
      threadId: r.thread_id,
      role: r.role as "user" | "assistant",
      content: r.content,
      toolTraces: JSON.parse(r.tool_traces_json || "[]"),
      cards: JSON.parse(r.cards_json || "[]"),
      createdAt: r.created_at,
    }));
  }

  appendMessage(params: {
    threadId: string;
    role: "user" | "assistant";
    content: string;
    toolTraces?: Array<{ name: string; summary: string }>;
    cards?: Array<{ type: string; data: Record<string, unknown> }>;
  }): TenantMessage {
    if (!this.getThread(params.threadId)) {
      throw new Error(`Thread not found in tenant store: ${params.threadId}`);
    }
    const id = `msg_${crypto.randomBytes(6).toString("hex")}`;
    const now = new Date().toISOString();
    this.db
      .query(
        "INSERT INTO messages (id, thread_id, role, content, tool_traces_json, cards_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        params.threadId,
        params.role,
        params.content,
        JSON.stringify(params.toolTraces ?? []),
        JSON.stringify(params.cards ?? []),
        now,
      );
    this.db
      .query("UPDATE threads SET updated_at = ? WHERE id = ?")
      .run(now, params.threadId);
    return {
      id,
      threadId: params.threadId,
      role: params.role,
      content: params.content,
      toolTraces: params.toolTraces ?? [],
      cards: params.cards ?? [],
      createdAt: now,
    };
  }

  listTalkingPoints(limit = 40, includeSuperseded = false): TalkingPoint[] {
    const sql = includeSuperseded
      ? "SELECT id, category, slot_key, content, source_thread_id, source_message_id, confidence, status, superseded_by, created_at FROM talking_points ORDER BY created_at DESC LIMIT ?"
      : "SELECT id, category, slot_key, content, source_thread_id, source_message_id, confidence, status, superseded_by, created_at FROM talking_points WHERE status = 'active' ORDER BY created_at DESC LIMIT ?";
    const rows = this.db.query(sql).all(limit) as Array<Record<string, string | null>>;
    return rows.map((r) => ({
      id: String(r.id),
      category: String(r.category) as TalkingPoint["category"],
      slotKey: String(r.slot_key || ""),
      content: String(r.content),
      sourceThreadId: String(r.source_thread_id || ""),
      sourceMessageId: String(r.source_message_id || ""),
      confidence: String(r.confidence || "confirmed") as TalkingPoint["confidence"],
      status: (r.status === "superseded" ? "superseded" : "active"),
      supersededBy: r.superseded_by ? String(r.superseded_by) : undefined,
      createdAt: String(r.created_at),
    }));
  }

  /**
   * Slot-key + semantic paraphrase consolidation:
   * - Exact or near-duplicate (`>= 0.56` Jaccard similarity in same category) is skipped.
   * - Same structured `slotKey` (e.g. `commercial:primary_terms`) supersedes the older active point
   *   while retaining full provenance (`status = 'superseded'`, `superseded_by = newId`).
   */
  addTalkingPoints(
    points: Array<{
      category: TalkingPoint["category"];
      slotKey?: string;
      content: string;
      sourceThreadId: string;
      sourceMessageId?: string;
      confidence?: "confirmed" | "proposed";
    }>,
  ): TalkingPoint[] {
    const active = this.listTalkingPoints(120, false);
    const inserted: TalkingPoint[] = [];
    const now = new Date().toISOString();

    for (const pt of points) {
      const clean = pt.content.trim();
      if (!clean) continue;
      const inferred = inferSlotKey(pt.category, clean);
      const slotKey = (inferred || pt.slotKey || "").trim().toLowerCase();
      const canonicalCategory = normalizeTalkingPointCategory(pt.category, clean, slotKey);

      // Skip exact or high-overlap paraphrases already active (including cross-category paraphrases)
      const duplicate = active.find(
        (ex) =>
          ex.content.toLowerCase().trim() === clean.toLowerCase() ||
          jaccardSimilarity(ex.content, clean) >= 0.52,
      );
      if (duplicate) continue;

      const id = `tp_${crypto.randomBytes(5).toString("hex")}`;
      const conf = pt.confidence || "confirmed";

      // If this slotKey already has an active row, supersede it cleanly (preserving provenance)
      if (slotKey) {
        const priorInSlot = active.filter((ex) => ex.slotKey === slotKey);
        for (const old of priorInSlot) {
          this.db
            .query("UPDATE talking_points SET status = 'superseded', superseded_by = ? WHERE id = ?")
            .run(id, old.id);
          const idx = active.indexOf(old);
          if (idx !== -1) active.splice(idx, 1);
        }
      }

      this.db
        .query(
          "INSERT INTO talking_points (id, category, slot_key, content, source_thread_id, source_message_id, confidence, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)",
        )
        .run(
          id,
          canonicalCategory,
          slotKey,
          clean,
          pt.sourceThreadId,
          pt.sourceMessageId || "",
          conf,
          now,
        );
      const created: TalkingPoint = {
        id,
        category: canonicalCategory,
        slotKey,
        content: clean,
        sourceThreadId: pt.sourceThreadId,
        sourceMessageId: pt.sourceMessageId || "",
        confidence: conf,
        status: "active",
        createdAt: now,
      };
      active.push(created);
      inserted.push(created);
    }
    return inserted;
  }

  deleteTalkingPoint(id: string): boolean {
    const res = this.db.query("DELETE FROM talking_points WHERE id = ?").run(id);
    return res.changes > 0;
  }

  listQuotes(): ContractorQuote[] {
    const rows = this.db
      .query("SELECT * FROM quotes ORDER BY updated_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      threadId: String(r.thread_id),
      title: String(r.title),
      deliverablesSummary: String(r.deliverables_summary),
      baseRateUsd: Number(r.base_rate_usd),
      usageRightsUsd: Number(r.usage_rights_usd),
      rawFootageUsd: Number(r.raw_footage_usd),
      totalUsd: Number(r.total_usd),
      usageRightsTerm: String(r.usage_rights_term),
      revisionsIncluded: Number(r.revisions_included),
      turnaroundHours: Number(r.turnaround_hours),
      status: String(r.status) as QuoteStatus,
      notes: String(r.notes || ""),
      acceptedAt: r.accepted_at ? String(r.accepted_at) : undefined,
      acceptedByEmail: r.accepted_by_email ? String(r.accepted_by_email) : undefined,
      updatedAt: String(r.updated_at),
    }));
  }

  getAcceptedQuote(preferredQuoteId?: string, threadId?: string): ContractorQuote | null {
    const accepted = this.listQuotes().filter((q) => q.status === "accepted");
    if (preferredQuoteId) {
      return (
        accepted.find(
          (q) => q.id === preferredQuoteId && (!threadId || q.threadId === threadId),
        ) ?? null
      );
    }
    if (threadId) {
      return accepted.find((q) => q.threadId === threadId) ?? null;
    }
    return null;
  }

  /**
   * Model/agent quote creation & counter-proposals.
   * Deterministic Customer-Consent Boundary:
   * `upsertQuote` NEVER permits setting status = 'accepted'. Acceptance requires an explicit
   * customer action through `transitionQuoteStatus(id, 'accepted', { actorEmail })`.
   */
  upsertQuote(params: {
    id?: string;
    threadId: string;
    title: string;
    deliverablesSummary: string;
    baseRateUsd: number;
    usageRightsUsd?: number;
    rawFootageUsd?: number;
    usageRightsTerm?: string;
    revisionsIncluded?: number;
    turnaroundHours?: number;
    status?: Exclude<QuoteStatus, "accepted">;
    notes?: string;
  }): ContractorQuote {
    if ((params.status as string) === "accepted") {
      throw new Error(
        "Customer-consent boundary violation: only an explicit customer acceptance action may mark a quote accepted.",
      );
    }
    const usage = params.usageRightsUsd ?? 0;
    const raw = params.rawFootageUsd ?? 0;
    const total = params.baseRateUsd + usage + raw;
    const now = new Date().toISOString();
    const id = params.id || `qt_${crypto.randomBytes(5).toString("hex")}`;
    const existing = this.listQuotes().find((q) => q.id === id);

    if (existing) {
      if (existing.status === "accepted") {
        throw new Error(
          `Quote ${id} is already accepted and locked — create a new addendum quote instead of modifying an accepted quote.`,
        );
      }
      const nextStatus = params.status ?? existing.status;
      if (
        nextStatus !== existing.status &&
        !QUOTE_TRANSITIONS[existing.status].includes(nextStatus)
      ) {
        throw new Error(
          `Illegal quote state transition: ${existing.status} -> ${nextStatus}`,
        );
      }
      this.db
        .query(
          `UPDATE quotes SET title=?, deliverables_summary=?, base_rate_usd=?, usage_rights_usd=?, raw_footage_usd=?, total_usd=?, usage_rights_term=?, revisions_included=?, turnaround_hours=?, status=?, notes=?, updated_at=? WHERE id=?`,
        )
        .run(
          params.title,
          params.deliverablesSummary,
          params.baseRateUsd,
          usage,
          raw,
          total,
          params.usageRightsTerm || existing.usageRightsTerm,
          params.revisionsIncluded ?? existing.revisionsIncluded,
          params.turnaroundHours ?? existing.turnaroundHours,
          nextStatus,
          params.notes ?? existing.notes,
          now,
          id,
        );
    } else {
      this.db
        .query(
          `INSERT INTO quotes (id, thread_id, title, deliverables_summary, base_rate_usd, usage_rights_usd, raw_footage_usd, total_usd, usage_rights_term, revisions_included, turnaround_hours, status, notes, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          params.threadId,
          params.title,
          params.deliverablesSummary,
          params.baseRateUsd,
          usage,
          raw,
          total,
          params.usageRightsTerm || "Organic only (30-day paid usage optional +$150)",
          params.revisionsIncluded ?? 1,
          params.turnaroundHours ?? 48,
          params.status || "proposed",
          params.notes || "",
          now,
        );
    }
    return this.listQuotes().find((q) => q.id === id)!;
  }

  transitionQuoteStatus(
    id: string,
    nextStatus: QuoteStatus,
    opts?: { notes?: string; actorEmail?: string },
  ): ContractorQuote {
    const existing = this.listQuotes().find((q) => q.id === id);
    if (!existing) throw new Error(`Quote not found: ${id}`);
    if (!QUOTE_TRANSITIONS[existing.status].includes(nextStatus)) {
      throw new Error(
        `Illegal quote state transition: ${existing.status} -> ${nextStatus}`,
      );
    }
    const now = new Date().toISOString();
    const acceptedAt = nextStatus === "accepted" ? now : existing.acceptedAt ?? null;
    const acceptedBy =
      nextStatus === "accepted"
        ? opts?.actorEmail || "authenticated-customer"
        : existing.acceptedByEmail ?? null;
    this.db
      .query(
        "UPDATE quotes SET status = ?, notes = ?, accepted_at = ?, accepted_by_email = ?, updated_at = ? WHERE id = ?",
      )
      .run(nextStatus, opts?.notes ?? existing.notes, acceptedAt, acceptedBy, now, id);
    this.logInteraction(
      existing.threadId,
      "quote_updated",
      `Quote ${id} -> ${nextStatus}${nextStatus === "accepted" ? ` (accepted by ${acceptedBy})` : ""}`,
    );
    return this.listQuotes().find((q) => q.id === id)!;
  }

  listDeliverables(): TenantDeliverable[] {
    const rows = this.db
      .query("SELECT * FROM deliverables ORDER BY updated_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      threadId: String(r.thread_id),
      quoteId: r.quote_id ? String(r.quote_id) : undefined,
      version: Number(r.version || 1),
      episodeSlug: String(r.episode_slug),
      title: String(r.title),
      status: String(r.status) as DeliverableStatus,
      brollUrl: String(r.broll_url || ""),
      outfit: String(r.outfit || ""),
      targetDurationSec: Number(r.target_duration_sec || 45),
      minDurationSec: Number(r.min_duration_sec || 40),
      maxDurationSec: Number(r.max_duration_sec || 52),
      brief: r.brief_json ? (JSON.parse(String(r.brief_json)) as CreativeBriefSpec) : undefined,
      evidence: r.evidence_json ? (JSON.parse(String(r.evidence_json)) as Record<string, unknown>) : undefined,
      jobId: r.job_id ? String(r.job_id) : undefined,
      durationSec: r.duration_sec !== null && r.duration_sec !== undefined ? Number(r.duration_sec) : undefined,
      lufs: r.lufs !== null && r.lufs !== undefined ? Number(r.lufs) : undefined,
      truePeak: r.true_peak !== null && r.true_peak !== undefined ? Number(r.true_peak) : undefined,
      silenceCount: r.silence_count !== null && r.silence_count !== undefined ? Number(r.silence_count) : undefined,
      qaVerdict: r.qa_verdict ? String(r.qa_verdict) : undefined,
      qaSummary: r.qa_summary ? String(r.qa_summary) : undefined,
      revisionNotes: String(r.revision_notes || ""),
      lastError: String(r.last_error || ""),
      updatedAt: String(r.updated_at),
    }));
  }

  getDeliverable(id: string): TenantDeliverable | null {
    return this.listDeliverables().find((d) => d.id === id) ?? null;
  }

  /**
   * Synchronous atomic SQLite claim for starting deliverable production.
   * Prevents concurrent POST /produce race conditions before any async work begins.
   */
  claimDeliverableForProduction(id: string): {
    claimed: boolean;
    previousStatus?: DeliverableStatus;
  } {
    const tx = this.db.transaction((deliverableId: string) => {
      const row = this.db
        .query("SELECT status FROM deliverables WHERE id = ?")
        .get(deliverableId) as { status?: string } | null;
      if (!row?.status) {
        return { claimed: false as const };
      }
      const previousStatus = row.status as DeliverableStatus;
      if (previousStatus !== "brief_locked" && previousStatus !== "revision_requested") {
        return { claimed: false as const, previousStatus };
      }
      const now = new Date().toISOString();
      const res = this.db
        .query(
          "UPDATE deliverables SET status = 'producing', updated_at = ? WHERE id = ? AND status IN ('brief_locked', 'revision_requested')",
        )
        .run(now, deliverableId);
      if (res.changes !== 1) {
        return { claimed: false as const, previousStatus };
      }
      return { claimed: true as const, previousStatus };
    });
    return tx(id);
  }

  rollbackDeliverableProductionClaim(
    id: string,
    restoreStatus: DeliverableStatus,
  ): void {
    if (restoreStatus !== "brief_locked" && restoreStatus !== "revision_requested") {
      throw new Error(`Invalid rollback status: ${restoreStatus}`);
    }
    const now = new Date().toISOString();
    this.db
      .query(
        "UPDATE deliverables SET status = ?, updated_at = ? WHERE id = ? AND status = 'producing'",
      )
      .run(restoreStatus, now, id);
  }

  /**
   * Updates production job metadata on a deliverable already atomically claimed in 'producing'
   * state without re-entering DELIVERABLE_TRANSITIONS (`producing -> producing`).
   */
  attachProductionJob(
    id: string,
    meta: {
      episodeSlug: string;
      outfit: string;
      productionConfigJson?: string;
      activeJobId?: string;
      quoteId?: string;
      version?: number;
      revisionNotes?: string;
      lastError?: string;
    },
  ): TenantDeliverable {
    const existing = this.getDeliverable(id);
    if (!existing) throw new Error(`Deliverable not found: ${id}`);
    if (existing.status !== "producing") {
      throw new Error(
        `Cannot attach production job to deliverable ${id} in status '${existing.status}' (expected 'producing').`,
      );
    }
    const now = new Date().toISOString();
    const res = this.db
      .query(
        `UPDATE deliverables
         SET quote_id=?, version=?, episode_slug=?, outfit=?, job_id=?, revision_notes=?, last_error=?, updated_at=?
         WHERE id=? AND status='producing'`,
      )
      .run(
        meta.quoteId ?? existing.quoteId ?? null,
        meta.version ?? existing.version,
        meta.episodeSlug,
        meta.outfit,
        meta.activeJobId ?? existing.jobId ?? null,
        meta.revisionNotes ?? existing.revisionNotes,
        meta.lastError ?? "",
        now,
        id,
      );
    if (res.changes !== 1) {
      throw new Error(`Failed to attach production job to deliverable ${id}`);
    }
    this.logInteraction(
      existing.threadId,
      "deliverable_updated",
      `Deliverable ${existing.id} (v${meta.version ?? existing.version}) -> producing${meta.activeJobId ? ` (job ${meta.activeJobId})` : ""}`,
    );
    return this.getDeliverable(id)!;
  }

  /**
   * Uncapped lookup mapping any episode slug (v1, v2, ...) to its deliverable metadata
   * for edge license verification.
   */
  lookupMediaMetaBySlug(
    slug: string,
  ): { deliverableId: string; version: number; episodeSlug: string } | null {
    const jobRow = this.db
      .query(
        "SELECT deliverable_id, version, episode_slug FROM render_jobs WHERE episode_slug = ? ORDER BY started_at DESC LIMIT 1",
      )
      .get(slug) as
      | { deliverable_id?: string; version?: number; episode_slug?: string }
      | null;
    if (jobRow?.deliverable_id) {
      return {
        deliverableId: String(jobRow.deliverable_id),
        version: Number(jobRow.version || 1),
        episodeSlug: String(jobRow.episode_slug || slug),
      };
    }
    const delRow = this.db
      .query(
        "SELECT id, version, episode_slug FROM deliverables WHERE episode_slug = ? LIMIT 1",
      )
      .get(slug) as
      | { id?: string; version?: number; episode_slug?: string }
      | null;
    if (delRow?.id) {
      return {
        deliverableId: String(delRow.id),
        version: Number(delRow.version || 1),
        episodeSlug: String(delRow.episode_slug || slug),
      };
    }
    return null;
  }

  createPitchedDeliverable(params: {
    threadId: string;
    quoteId?: string;
    episodeSlug: string;
    title: string;
    brollUrl: string;
    outfit: string;
    brief: CreativeBriefSpec;
  }): TenantDeliverable {
    const now = new Date().toISOString();
    const id = `del_${crypto.randomBytes(5).toString("hex")}`;
    this.db
      .query(
        `INSERT INTO deliverables (id, thread_id, quote_id, version, episode_slug, title, status, broll_url, outfit, target_duration_sec, min_duration_sec, max_duration_sec, brief_json, revision_notes, updated_at)
         VALUES (?, ?, ?, 1, ?, ?, 'pitched', ?, ?, ?, ?, ?, ?, '', ?)`,
      )
      .run(
        id,
        params.threadId,
        params.quoteId ?? null,
        params.episodeSlug,
        params.title,
        params.brollUrl,
        params.outfit,
        params.brief.targetDurationSec,
        params.brief.minDurationSec,
        params.brief.maxDurationSec,
        JSON.stringify(params.brief),
        now,
      );
    this.logInteraction(
      params.threadId,
      "deliverable_updated",
      `Pitched creative brief ${id}: "${params.title}" (target ${params.brief.targetDurationSec}s, range ${params.brief.minDurationSec}-${params.brief.maxDurationSec}s)`,
    );
    return this.getDeliverable(id)!;
  }

  /**
   * Enforces explicit commercial + brief prerequisites:
   * - `pitched -> brief_locked` REQUIRES an accepted quote in this tenant store!
   * - `brief_locked|revision_requested -> producing` REQUIRES an accepted quote!
   * - `in_review -> revision_requested` REQUIRES non-empty revisionNotes!
   */
  transitionDeliverableStatus(
    id: string,
    nextStatus: DeliverableStatus,
    opts?: {
      revisionNotes?: string;
      lastError?: string;
      quoteId?: string;
      version?: number;
      episodeSlug?: string;
      outfit?: string;
      jobId?: string;
      durationSec?: number;
      lufs?: number;
      truePeak?: number;
      silenceCount?: number;
      qaVerdict?: string;
      qaSummary?: string;
      evidence?: Record<string, unknown>;
    },
  ): TenantDeliverable {
    const existing = this.getDeliverable(id);
    if (!existing) throw new Error(`Deliverable not found: ${id}`);
    if (!DELIVERABLE_TRANSITIONS[existing.status].includes(nextStatus)) {
      throw new Error(
        `Illegal deliverable state transition: ${existing.status} -> ${nextStatus}`,
      );
    }

    let linkedQuoteId = opts?.quoteId ?? existing.quoteId;
    if (nextStatus === "brief_locked" || nextStatus === "producing") {
      const accepted = this.getAcceptedQuote(linkedQuoteId, existing.threadId);
      if (!accepted) {
        throw new Error(
          `Cannot move deliverable to '${nextStatus}' before an accepted commercial quote exists.`,
        );
      }
      linkedQuoteId = accepted.id;
    }

    // Require non-empty revisionNotes for customer revision_requested (not failure rollback which already has notes)
    const effectiveRevisionNotes = opts?.revisionNotes ?? existing.revisionNotes;
    if (
      nextStatus === "revision_requested" &&
      existing.status !== "producing" &&
      !effectiveRevisionNotes.trim()
    ) {
      throw new Error("Revision notes are required when requesting a revision.");
    }

    const nextLastError =
      opts?.lastError !== undefined
        ? opts.lastError
        : nextStatus === "in_review" ||
            nextStatus === "approved" ||
            (existing.status === "in_review" && nextStatus === "revision_requested")
          ? ""
          : existing.lastError;
    const now = new Date().toISOString();
    this.db
      .query(
        `UPDATE deliverables
         SET status=?, quote_id=?, version=?, episode_slug=?, outfit=?, job_id=?, duration_sec=?, lufs=?, true_peak=?, silence_count=?, qa_verdict=?, qa_summary=?, evidence_json=?, revision_notes=?, last_error=?, updated_at=?
         WHERE id=?`,
      )
      .run(
        nextStatus,
        linkedQuoteId ?? null,
        opts?.version ?? existing.version,
        opts?.episodeSlug ?? existing.episodeSlug,
        opts?.outfit ?? existing.outfit,
        opts?.jobId ?? existing.jobId ?? null,
        opts?.durationSec ?? existing.durationSec ?? null,
        opts?.lufs ?? existing.lufs ?? null,
        opts?.truePeak ?? existing.truePeak ?? null,
        opts?.silenceCount ?? existing.silenceCount ?? null,
        opts?.qaVerdict ?? existing.qaVerdict ?? null,
        opts?.qaSummary ?? existing.qaSummary ?? null,
        opts?.evidence ? JSON.stringify(opts.evidence) : existing.evidence ? JSON.stringify(existing.evidence) : null,
        effectiveRevisionNotes,
        nextLastError,
        now,
        id,
      );
    this.logInteraction(
      existing.threadId,
      "deliverable_updated",
      `Deliverable ${existing.id} (v${opts?.version ?? existing.version}) -> ${nextStatus}${opts?.lastError ? ` (error: ${opts.lastError.slice(0, 100)})` : opts?.revisionNotes ? `: ${opts.revisionNotes.slice(0, 120)}` : ""}`,
    );
    return this.getDeliverable(id)!;
  }

  // --- PERSISTENT RENDER JOBS (survives process restarts) ---

  createRenderJob(params: {
    id: string;
    threadId: string;
    deliverableId: string;
    version: number;
    episodeSlug: string;
    initialLog: string;
  }): PersistedRenderJob {
    const now = new Date().toISOString();
    const logs = [`[${now.slice(11, 19)}] ${params.initialLog}`];
    this.db
      .query(
        `INSERT INTO render_jobs (id, thread_id, deliverable_id, version, episode_slug, state, logs_json, started_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'idle', ?, ?, ?)`,
      )
      .run(
        params.id,
        params.threadId,
        params.deliverableId,
        params.version,
        params.episodeSlug,
        JSON.stringify(logs),
        now,
        now,
      );
    return this.getRenderJob(params.id)!;
  }

  updateRenderJob(
    id: string,
    patch: {
      state?: RenderJobState;
      appendLog?: string;
      checkpointId?: string;
      durationSec?: number;
      lufs?: number;
      truePeak?: number;
      silenceCount?: number;
      qaVerdict?: string;
      qaSummary?: string;
      transcript?: string;
      usage?: UsageSummary;
      error?: string;
    },
  ): PersistedRenderJob {
    const cur = this.getRenderJob(id);
    if (!cur) throw new Error(`Render job not found: ${id}`);
    const now = new Date().toISOString();
    const logs = [...cur.logs];
    if (patch.appendLog) {
      logs.push(`[${now.slice(11, 19)}] ${patch.appendLog}`);
    }
    this.db
      .query(
        `UPDATE render_jobs
         SET state=?, logs_json=?, checkpoint_id=?, duration_sec=?, lufs=?, true_peak=?, silence_count=?, qa_verdict=?, qa_summary=?, transcript=?, usage_json=?, error=?, updated_at=?
         WHERE id=?`,
      )
      .run(
        patch.state ?? cur.state,
        JSON.stringify(logs),
        patch.checkpointId ?? cur.checkpointId ?? null,
        patch.durationSec ?? cur.durationSec ?? null,
        patch.lufs ?? cur.lufs ?? null,
        patch.truePeak ?? cur.truePeak ?? null,
        patch.silenceCount ?? cur.silenceCount ?? null,
        patch.qaVerdict ?? cur.qaVerdict ?? null,
        patch.qaSummary ?? cur.qaSummary ?? null,
        patch.transcript ?? cur.transcript ?? null,
        patch.usage ? JSON.stringify(patch.usage) : cur.usage ? JSON.stringify(cur.usage) : null,
        patch.error ?? cur.error ?? null,
        now,
        id,
      );
    return this.getRenderJob(id)!;
  }

  getRenderJob(id: string): PersistedRenderJob | null {
    const r = this.db
      .query("SELECT * FROM render_jobs WHERE id = ?")
      .get(id) as Record<string, unknown> | null;
    if (!r) return null;
    return this.mapJobRow(r);
  }

  listRenderJobs(limit = 30): PersistedRenderJob[] {
    const rows = this.db
      .query("SELECT * FROM render_jobs ORDER BY started_at DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapJobRow(r));
  }

  private mapJobRow(r: Record<string, unknown>): PersistedRenderJob {
    return {
      id: String(r.id),
      customerId: this.customerId,
      threadId: String(r.thread_id),
      deliverableId: String(r.deliverable_id),
      version: Number(r.version || 1),
      episodeSlug: String(r.episode_slug),
      state: String(r.state) as RenderJobState,
      logs: JSON.parse(String(r.logs_json || "[]")),
      checkpointId: r.checkpoint_id ? String(r.checkpoint_id) : undefined,
      durationSec: r.duration_sec !== null && r.duration_sec !== undefined ? Number(r.duration_sec) : undefined,
      lufs: r.lufs !== null && r.lufs !== undefined ? Number(r.lufs) : undefined,
      truePeak: r.true_peak !== null && r.true_peak !== undefined ? Number(r.true_peak) : undefined,
      silenceCount: r.silence_count !== null && r.silence_count !== undefined ? Number(r.silence_count) : undefined,
      qaVerdict: r.qa_verdict ? String(r.qa_verdict) : undefined,
      qaSummary: r.qa_summary ? String(r.qa_summary) : undefined,
      transcript: r.transcript ? String(r.transcript) : undefined,
      usage: r.usage_json ? (JSON.parse(String(r.usage_json)) as UsageSummary) : undefined,
      error: r.error ? String(r.error) : undefined,
      startedAt: String(r.started_at),
      updatedAt: String(r.updated_at),
    };
  }

  logInteraction(
    threadId: string,
    eventType: InteractionLogEntry["eventType"],
    summary: string,
  ): InteractionLogEntry {
    const id = `log_${crypto.randomBytes(5).toString("hex")}`;
    const now = new Date().toISOString();
    this.db
      .query(
        "INSERT INTO interaction_log (id, thread_id, event_type, summary, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(id, threadId, eventType, summary, now);
    return { id, threadId, eventType, summary, createdAt: now };
  }

  listInteractions(limit = 40): InteractionLogEntry[] {
    const rows = this.db
      .query(
        "SELECT id, thread_id, event_type, summary, created_at FROM interaction_log ORDER BY created_at DESC LIMIT ?",
      )
      .all(limit) as Array<Record<string, string>>;
    return rows.map((r) => ({
      id: r.id,
      threadId: r.thread_id,
      eventType: r.event_type as InteractionLogEntry["eventType"],
      summary: r.summary,
      createdAt: r.created_at,
    }));
  }
}

export function openCustomerStore(auth: AuthContext): CustomerStore {
  return new CustomerStore(auth);
}

/** Close cached SQLite handles (used in restart-recovery unit tests). */
export function closeAllTenantDbsForTest(): void {
  for (const db of openDbs.values()) {
    try {
      db.close();
    } catch {}
  }
  openDbs.clear();
}

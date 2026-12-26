#!/usr/bin/env bun
import { getConnectorSummary } from "./connectors/gateway.ts";
import { getGitHubUser } from "./connectors/services.ts";
import {
  createPersonaProfile,
  listPersonas,
  loadCastProfile,
  regenerateProfileCard,
} from "./pipeline/cast.ts";
import {
  generateEpisodePitch,
  getJob,
  respondAsPersona,
  startAssembleUploadedJob,
  startDemoProductionJob,
} from "./pipeline/studio.ts";

const [cmd, ...rest] = process.argv.slice(2);

function getFlag(name: string, fallback?: string): string | undefined {
  const idx = rest.indexOf(`--${name}`);
  if (idx !== -1 && rest[idx + 1]) return rest[idx + 1];
  return fallback;
}

async function waitForJob(jobId: string) {
  let lastLogCount = 0;
  while (true) {
    const job = getJob(jobId);
    if (!job) throw new Error(`Job ${jobId} disappeared`);
    while (lastLogCount < job.logs.length) {
      console.log(job.logs[lastLogCount]);
      lastLogCount++;
    }
    if (job.state === "ready") {
      console.log("\nDONE:", JSON.stringify({
        slug: job.episodeSlug,
        durationSec: job.assemble?.durationSec,
        lufs: job.assemble?.audioCheck.integrated_lufs,
        truePeak: job.assemble?.audioCheck.true_peak_dbtp,
        qa: job.qa,
        integrations: job.integrations,
      }, null, 2));
      return;
    }
    if (job.state === "failed") {
      console.error("JOB FAILED:", job.error);
      process.exit(1);
    }
    await Bun.sleep(1000);
  }
}

switch (cmd) {
  case "status": {
    const connectors = await getConnectorSummary();
    const gh = await getGitHubUser().catch(() => null);
    const personas = await listPersonas();
    console.log(JSON.stringify({ zeroSecretsOnSprite: true, githubUser: gh?.login ?? null, personas, connectors }, null, 2));
    break;
  }
  case "create-cast": {
    const brief = getFlag("brief");
    if (!brief) {
      console.error('Usage: bun run cli create-cast --brief "..." [--name "..."] [--city "..."] [--niche "..."]');
      process.exit(1);
    }
    const out = await createPersonaProfile({
      brief,
      name: getFlag("name"),
      city: getFlag("city"),
      niche: getFlag("niche"),
      age: getFlag("age") ? Number(getFlag("age")) : undefined,
      voiceGender: getFlag("voice") === "male" ? "male" : "female",
    });
    console.log(JSON.stringify({
      id: out.profile.id,
      displayName: out.profile.displayName,
      city: out.profile.bible?.city,
      wardrobeCount: out.profile.bible?.wardrobe.length,
      belongingsCount: out.profile.bible?.belongings.length,
      profileCard: out.profile.profileCardPath,
      checkpointId: out.checkpointId,
      pineconeSync: out.pineconeSync,
    }, null, 2));
    break;
  }
  case "render-card": {
    const id = getFlag("persona", "sample-creator")!;
    const out = await regenerateProfileCard(id);
    console.log("PROFILE CARD READY:", out);
    break;
  }
  case "cast": {
    const id = getFlag("persona", "sample-creator")!;
    console.log(JSON.stringify(await loadCastProfile(id), null, 2));
    break;
  }
  case "reply": {
    const personaId = getFlag("persona", "sample-creator")!;
    const message = getFlag("message");
    const channel = (getFlag("channel", "chat") as
      | "chat"
      | "tiktok-comment"
      | "instagram-comment"
      | "youtube-comment"
      | "x-reply");
    if (!message) {
      console.error('Usage: bun run cli reply --persona <id> --message "..." [--channel chat|tiktok-comment|x-reply]');
      process.exit(1);
    }
    console.log(JSON.stringify(await respondAsPersona({ personaId, message, channel }), null, 2));
    break;
  }
  case "pitch": {
    const personaId = getFlag("persona", "sample-creator")!;
    const topicHint = getFlag("topic");
    const script = await generateEpisodePitch({ personaId, topicHint });
    console.log(JSON.stringify(script, null, 2));
    break;
  }
  case "produce-demo": {
    const personaId = getFlag("persona", "sample-creator")!;
    const topicHint = getFlag("topic");
    const githubRepo = getFlag("repo");
    const job = startDemoProductionJob({ personaId, topicHint, githubRepo });
    await waitForJob(job.id);
    break;
  }
  case "assemble": {
    const personaId = getFlag("persona", "sample-creator")!;
    const episodeSlug = getFlag("slug");
    if (!episodeSlug) {
      console.error("Usage: bun run cli assemble --persona <id> --slug <episode-slug>");
      process.exit(1);
    }
    const job = startAssembleUploadedJob({ personaId, episodeSlug });
    await waitForJob(job.id);
    break;
  }
  default: {
    console.log(`deep-creator-sprite CLI

Step 1 — Cast Profile:
  create-cast --brief "..." [--name "..."] [--city "..."] [--niche "..."]
  render-card --persona <id>
  cast --persona <id>

Step 2 — In-Character Agent Responses:
  reply --persona <id> --message "..." [--channel chat|tiktok-comment|x-reply]

Step 3 — Episode Production:
  pitch --persona <id> [--topic "..."]
  produce-demo --persona <id> [--topic "..."] [--repo owner/repo]
  assemble --persona <id> --slug <slug>

Diagnostics:
  status
`);
  }
}

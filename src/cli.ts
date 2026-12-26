#!/usr/bin/env bun
import { getConnectorSummary } from "./connectors/gateway.ts";
import { getGitHubUser, queryEpisodeMemory, searchContext } from "./connectors/services.ts";
import {
  fetchCityWeather,
  getActivePersonaId,
  listPersonas,
  loadCastProfile,
  pickOutfitForWeather,
  regenerateProfileCard,
  setActivePersonaId,
} from "./pipeline/cast.ts";
import { getJob, startRenderEpisodeJob } from "./pipeline/studio.ts";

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
      console.log(
        "\nDONE:",
        JSON.stringify(
          {
            slug: job.episodeSlug,
            durationSec: job.assemble?.durationSec,
            lufs: job.assemble?.audioCheck.integrated_lufs,
            truePeak: job.assemble?.audioCheck.true_peak_dbtp,
            silences: job.assemble?.audioCheck.silence_windows.length,
          },
          null,
          2,
        ),
      );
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
    const activePersonaId = await getActivePersonaId();
    console.log(
      JSON.stringify(
        {
          zeroSecretsOnSprite: true,
          activePersonaId,
          githubUser: gh?.login ?? null,
          personas,
          connectors,
        },
        null,
        2,
      ),
    );
    break;
  }
  case "use-cast": {
    const id = getFlag("persona") || rest[0];
    if (!id) {
      console.error("Usage: bun run cli use-cast --persona <id>");
      process.exit(1);
    }
    const active = await setActivePersonaId(id);
    console.log(JSON.stringify({ ok: true, activePersonaId: active }, null, 2));
    break;
  }
  case "cast": {
    const id = getFlag("persona", "sample-creator")!;
    const cast = await loadCastProfile(id);
    const weather = cast.bible
      ? await fetchCityWeather(
          cast.bible.city,
          cast.bible.latitude,
          cast.bible.longitude,
        ).catch(() => null)
      : null;
    console.log(
      JSON.stringify(
        {
          ...cast,
          weather,
          recommendedOutfitToday: pickOutfitForWeather(cast, weather),
        },
        null,
        2,
      ),
    );
    break;
  }
  case "render-card": {
    const id = getFlag("persona", "sample-creator")!;
    console.log("PROFILE CARD READY:", await regenerateProfileCard(id));
    break;
  }
  case "research": {
    const personaId = getFlag("persona", "sample-creator")!;
    const query = getFlag("query");
    if (!query) {
      console.error('Usage: bun run cli research --persona <id> --query "..."');
      process.exit(1);
    }
    const [context, memory] = await Promise.all([
      searchContext(query, 5),
      queryEpisodeMemory(personaId, query, 5),
    ]);
    console.log(JSON.stringify({ context, memory }, null, 2));
    break;
  }
  case "render": {
    const personaId = getFlag("persona", "sample-creator")!;
    const episodeSlug = getFlag("slug");
    const mode =
      getFlag("mode", "scratch-tts") === "uploaded-clips"
        ? "uploaded-clips"
        : "scratch-tts";
    if (!episodeSlug) {
      console.error(
        "Usage: bun run cli render --persona <id> --slug <slug> [--mode scratch-tts|uploaded-clips]",
      );
      process.exit(1);
    }
    const job = startRenderEpisodeJob({ personaId, episodeSlug, mode });
    await waitForJob(job.id);
    break;
  }
  default: {
    console.log(`deep-creator-sprite CLI (Open-Source Multi-Tenant UGC Creator Agent Shell)

Commands:
  status                                          Inspect zero-secret Sprites Connectors, active persona & casts
  use-cast --persona <id>                         Activate a cast persona (persisted in data/.active-persona)
  cast --persona <id>                             Read Cast Bible + live Open-Meteo weather & outfit
  render-card --persona <id>                      Re-render visual 1400x920 profile-card.png
  research --persona <id> --query "..."           Run Context.dev live search + Pinecone continuity check
  render --persona <id> --slug <slug> [--mode scratch-tts|uploaded-clips]
                                                  Assemble via Deepgram Nova-3 + Chromium + FFmpeg -14.5 LUFS
`);
  }
}

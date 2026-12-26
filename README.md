# Deep Creator Sprite

**A zero-secret, autonomous 9:16 vertical AI Creator Studio Agent running on a [Fly.io Sprite](https://fly.io/sprites/).**  
Built for **Fly.io Hack-mas 2026**.

## What It Does

`deep-creator-sprite` lives persistently on a single Fly.io Sprite and runs a full pro-vlogger short-form production pipeline without storing a single API key or OAuth token on the machine:

1. **Locked Cast Bible on Persistent Disk** — Stores each persona's verbatim Character Passport, Rotating Wardrobe Closet, Personal Belongings Inventory, Voice Lock, and `episodes/LOG.md`.
2. **Live Research + Semantic Continuity** — Queries **Exa** for live news/sources and **Pinecone** for prior episode memory (preventing duplicate topics and back-to-back framing repeats).
3. **5-Beat Anti-Slop Scripting** — Calls **OpenRouter** through the Sprites Gateway to draft a tight 5-beat vlogger story, verbatim **Google Flow (`Omni 1.2 Flash`)** shot prompts, and hook-only social captions.
4. **Heavy Linux Media Compute Inside the Sprite** —
   - **Playwright + headless Chromium**: captures chrome-free live mobile documentary B-roll, renders transparent `1080×340` safe-zone kinetic caption PNGs, and renders `1080×1920` editorial covers (`cover-9x16.jpg`).
   - **Deepgram Connector**: Linux-native **Nova-3** word-level ASR timestamps (tight silence trims, pause detection, zero-drift captions) + **Aura-2** TTS for rapid scratch/demo episodes.
   - **FFmpeg**: sample-exact A/V crossfades, B-roll J/L-cut overlays, subtle `-36 dB` ambient room-tone bed, 2-pass broadcast `loudnorm` (`-14.5 LUFS`, `<= -1.0 dBTP`, `1080×1920` `30 fps`), measured `audio-check`, and `qa-beats.png` / `qa-phone-360.png` contact sheets.
5. **Independent Vision QA + Zero-Secret Sync** — Reviews `qa-beats.png`, `cover-9x16.jpg`, and audio metrics via OpenRouter, creates a 1-second **Sprite Checkpoint**, upserts episode memory to **Pinecone**, commits logs via **GitHub**, exports finished bundles to **Box** (when connected), and connects to **Buffer** (`custom_api`).

## Architecture (Zero Secrets on Disk)

Every external API call is discovered at runtime from `http://sprite.internal/v1/gateway/list` (Sprites 2 gateway) and proxied through Fly.io's control plane:

| Connector | Role |
| :--- | :--- |
| **Deepgram** | `nova-3` word-level ASR timestamps + `aura-2` TTS scratch voiceover |
| **Pinecone** | Semantic episode continuity memory & anti-repeat vector search |
| **Exa** | Live topic research & verified documentary source URLs |
| **OpenRouter** | 5-beat vlogger scripting, hook captions, & Vision QA anomaly review |
| **GitHub** | Authenticated Cast Bible & episode production log sync |
| **Box** *(optional)* | Automatic upload of `final.mp4`, `cover-9x16.jpg`, `qa-beats.png`, `REVIEW.md` |
| **Buffer** *(custom_api, optional)* | Multi-channel social draft staging |

## Quickstart on Fly.io Sprites

```bash
# 1. Create and label your Sprite
fly sprites create -o <your-org> deep-creator-sprite
fly sprites labels add -o <your-org> creator-agent deep-creator-sprite

# 2. Enable Sprites Connectors in Fly.io Dashboard → Sprites → Connectors
#    Grant access to label `creator-agent` for:
#    OpenRouter, Exa, Deepgram, Pinecone, GitHub (+ optional Box / Buffer)

# 3. Bootstrap ffmpeg + Playwright Chromium inside the Sprite
fly sprites exec -s deep-creator-sprite -- bash -c '
  sudo apt-get update && sudo apt-get install -y ffmpeg fonts-liberation fonts-dejavu-core fonts-noto-color-emoji &&
  mkdir -p /home/sprite/app && cd /home/sprite/app &&
  bun install && npx playwright install chromium && sudo npx playwright install-deps chromium
'

# 4. Run the Studio Web UI as a persistent Sprite HTTP service on port 8080
fly sprites exec -s deep-creator-sprite -- \
  sprite-env services create studio --cmd /opt/s2-default/bin/bun --args run,src/server/index.ts --dir /home/sprite/app --http-port 8080
```

## CLI Usage (Inside the Sprite)

```bash
bun run cli status
bun run cli pitch --persona sample-creator --topic "Why Fly.io Sprites beat plain containers for personal agents"
bun run cli produce-demo --persona sample-creator --topic "Why Fly.io Sprites beat plain containers for personal agents"
bun run cli assemble --persona sample-creator --slug 2026-12-26-my-episode
```

## License

MIT

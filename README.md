<h1 align="center">Deep Creator Sprite — Chloe Park</h1>

<h3 align="center">A persistent, zero-secret AI UGC Creator Endpoint living on a Fly.io Sprite — talk to her, negotiate creative direction, pitch any brand, and produce mastered 9:16 videos</h3>

<p align="center">
  <b>Live UGC Brand Sessions</b> · <b>Autonomous Heartbeat</b> · <b>Zero-Secret Sprites Connectors</b> · <b>MCP (`/mcp`)</b> · <b>Deepgram</b> · <b>Pinecone</b> · <b>Exa</b> · <b>GitHub</b> · <b>Box</b>
</p>

---

## What It Is

Instead of a one-off prompt wrapper, **Chloe Park** lives persistently on a **Fly.io Sprite** as a real, opinionated, multi-brand UGC creator endpoint:

- **Talk, Discuss, & Negotiate with Her:** Any founder or brand can open a persistent session with Chloe, drop their product URL (BCPropertyCheck, Fly.io, Deepgram, Pinecone, or their own startup), negotiate hooks and deliverables, and watch her push back in-character on cringey ad reads in favor of **receipts-not-shill** documentary angles.
- **Locked Identity & Live Weather Continuity:** Chloe keeps her verbatim Character Passport, 10 real weather-matched Vancouver outfits (auto-picked daily from live Open-Meteo weather), Personal Belongings Inventory, Voice Lock, and Banned AI-Slop guardrails on the Sprite's persistent disk — plus semantic continuity memory in **Pinecone**.
- **Real 9:16 Production Inside the Sprite:** When you agree on an angle, the Sprite captures chrome-free live mobile **Playwright** B-roll of your brand's website, aligns word-level timestamps via **Deepgram Nova-3**, renders safe-zone kinetic captions + a `1080×1920` editorial cover with Chloe's weather-matched frame, masters `final.mp4` to **`-14.5 LUFS` / `<= -1.0 dBTP`** via **FFmpeg 8**, renders `qa-beats.png`, and snapshots a 1-second **Sprite Checkpoint**.
- **Doing Her Own Thing Between Collabs:** Scheduled via Fly Sprite Automations, Chloe wakes on her own to check Vancouver weather, research local & tech news via **Exa**, and queue organic X dispatches & episode angles in her **Approval Feed** (never publishing without human approval).
- **Zero-Secret Connectors + Subscription CLI Support:** Every external API (`Exa`, `Deepgram`, `Pinecone`, `GitHub`, `Box`, `Buffer`, optional `OpenRouter`) runs through Fly.io's Sprites Gateway (`http://sprite.internal/v1/gateway/...`) with zero API keys on the Sprite — and the Sprite brain runs on your signed-in `claude` / `codex` / `gemini` CLI (`SPRITE_BRAIN_CLI`) or MCP (`/mcp`) from your coding agent.

## Install With Your Agent

Paste this prompt into **Claude Code**, **Codex**, **Gemini CLI**, or **Antigravity** (follows [`AGENTS.md`](AGENTS.md)):

```text
Install and set up Deep Creator Sprite (https://github.com/hanhylee/deep-creator-sprite) on a Fly.io Sprite.
Follow its AGENTS.md:
1. Check `fly auth whoami` (ask me to run `fly auth login` if needed).
2. Create and label the Sprite (`creator-agent`), install ffmpeg + Playwright Chromium + the app, and start the `studio` service on port 8080.
3. Give me the Fly.io Dashboard Connector links for Deepgram, Pinecone, Exa, and GitHub (plus optional Box/Buffer/OpenRouter). Never put any key in chat, shell history, or files on the Sprite.
4. Forward port 8080 (`fly sprites proxy 8080`) and give me the live URL to start a Brand Session with Chloe Park (or connect `/mcp`).
```

## Zero-Secret Fly.io Sprites Connectors

| Connector | Role |
| :--- | :--- |
| **Deepgram** | Linux-native `nova-3` word-level ASR timestamps + `aura-2` TTS scratch tracks |
| **Pinecone** | Semantic Cast Bible & episode continuity memory (`llama-text-embed-v2`) |
| **Exa** | Live brand/product research & verified documentary source URLs |
| **GitHub** | Authenticated Cast Bible & `LOG.md` sync |
| **Box** *(optional)* | Auto-uploads finished `final.mp4`, `cover-9x16.jpg`, `qa-beats.png`, `REVIEW.md` |
| **Buffer** *(`custom_api`, optional)* | Multi-platform draft staging |

Built for **Fly.io Hack-mas 2026**. MIT License.

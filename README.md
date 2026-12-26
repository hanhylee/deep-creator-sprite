<h1 align="center">Deep Creator Sprite</h1>

<h3 align="center">An open-source, zero-secret AI creator studio agent living on a Fly.io Sprite</h3>

<p align="center">
  <b>Claude Code</b> · <b>Codex</b> · <b>Gemini CLI</b> · <b>OpenRouter</b> · <b>Deepgram</b> · <b>Pinecone</b> · <b>Exa</b> · <b>GitHub</b> · <b>Box</b>
</p>

---

## Install with your agent

Paste this prompt into **Claude Code**, **Codex**, **Gemini CLI**, or **Antigravity**. Your agent provisions the Fly.io Sprite, installs `ffmpeg` + Playwright Chromium, starts the persistent chat server, and gives you the 1-click Fly Connector links — **zero Docker required and zero API keys on the box** (follows [`AGENTS.md`](AGENTS.md)).

```text
Install and set up Deep Creator Sprite (https://github.com/hanhylee/deep-creator-sprite) on a Fly.io Sprite.
Follow its AGENTS.md:
1. Check `fly auth whoami` (ask me to run `fly auth login` if needed).
2. Create and label the Sprite (`creator-agent`), install ffmpeg + Playwright Chromium + the app, and start the `studio` HTTP service on port 8080.
3. Print the direct Fly.io Dashboard Connector setup links for Deepgram, Pinecone, Exa, GitHub, and OpenRouter (or let me sign into Claude Code / Codex / Gemini CLI inside the Sprite to use my existing subscription). Never put any key in chat, shell history, or files on the Sprite.
4. Start `fly sprites proxy 8080` and tell me the local chat URL once `/api/health` returns 200.
```

## What it does

Message your agent in Chat (no sprawling forms) and it runs the entire pro-vlogger 9:16 production loop persistently on your Fly Sprite:

- **It builds your Cast Profile first.** Describe a persona in 1 sentence — the agent researches real local neighborhoods via **Exa**, authors a structured **Cast Bible** (`profile.json`, `passport.md`, `personality.md`, `voice-profile.json` with verbatim Identity Lock, Voice Lock, 6 weather-matched outfits, 8+ locked personal belongings, and anti-slop guardrails), and renders a visual **Profile Card** right inside the chat.
- **It watches live weather & trends.** Checks live city weather (Open-Meteo), selects today's non-repeating outfit, queries **Exa** for real local receipts, and checks **Pinecone** episode memory so you never repeat a topic or framing.
- **It shoots, masters, & QAs on the Sprite.** Captures chrome-free mobile **Playwright** B-roll, aligns word-level timestamps via **Deepgram Nova-3**, renders safe-zone kinetic captions + `1080×1920` editorial covers in headless **Chromium**, masters to **`-14.5 LUFS` / `<= -1.0 dBTP`** via **FFmpeg**, runs an independent **Vision QA** pass, and drops the playable 9:16 video right into chat.
- **It replies in-character.** Uses the exact same Cast Profile + Pinecone episode memory to draft natural TikTok, Instagram, YouTube Shorts, and X replies.
- **It repeats on schedule — and never publishes without you.** Set daily morning routines via **Fly Sprite Automations**; every video and draft waits for your explicit approval.
- **Runs on your model choice.** Switch between **Claude Code**, **Codex**, **Gemini CLI** (all preinstalled on Fly Sprites — bring your own subscription!), or the zero-secret **OpenRouter Connector**.

## Run it in one command

```sh
curl -fsSL https://raw.githubusercontent.com/hanhylee/deep-creator-sprite/main/install.sh | sh
```

Or run inside an existing Sprite:

```sh
git clone https://github.com/hanhylee/deep-creator-sprite.git /home/sprite/app
cd /home/sprite/app && chmod +x install.sh && ./install.sh
```

## Zero-Secret Architecture (Fly.io Sprites Connectors)

Every external API call is discovered at runtime from `http://sprite.internal/v1/gateway/list` (Sprites 2). Raw credentials stay encrypted in Fly.io's control plane and never enter the Sprite filesystem or environment.

| Connector | Purpose |
| :--- | :--- |
| **Deepgram** | Linux-native `nova-3` word-level ASR timestamps + `aura-2` TTS scratch voiceovers |
| **Pinecone** | Semantic episode continuity memory & anti-repeat recall (`llama-text-embed-v2`) |
| **Exa** | Live local news, neighborhood research, & documentary source URLs |
| **OpenRouter** *(or preinstalled Claude/Codex/Gemini CLI)* | Conversational agent loop, Cast Bible authoring, 5-beat scripting, Vision QA |
| **GitHub** | Authenticated Cast Bible & `LOG.md` sync |
| **Box** *(optional)* | Auto-uploads finished `final.mp4`, `cover-9x16.jpg`, `qa-beats.png`, and `REVIEW.md` |
| **Buffer** *(`custom_api`, optional)* | Multi-platform draft staging |

## Built for Fly.io Hack-mas 2026

MIT License.

<h1 align="center">Deep Creator Sprite</h1>

<h3 align="center">Zero-secret AI creator studio living on a Fly.io Sprite — drive it via MCP inside Claude Code / Codex / Antigravity / T3 Code, or talk to it from a floating desktop voice pill</h3>

<p align="center">
  <b>MCP Server (`/mcp`)</b> · <b>Floating Voice Pill (macOS/Win/Linux)</b> · <b>Claude Code</b> · <b>Codex</b> · <b>Gemini CLI</b> · <b>Deepgram</b> · <b>Pinecone</b> · <b>Exa</b> · <b>GitHub</b> · <b>Box</b>
</p>

---

## Install with your agent

Paste this prompt into **Claude Code**, **Codex**, **Gemini CLI**, or **Antigravity**. Your agent provisions the Fly.io Sprite, installs `ffmpeg` + Playwright Chromium, starts the persistent studio & MCP server, and gives you the 1-click Fly Connector links — **zero Docker required and zero API keys on your laptop or Sprite** (follows [`AGENTS.md`](AGENTS.md)).

```text
Install and set up Deep Creator Sprite (https://github.com/hanhylee/deep-creator-sprite) on a Fly.io Sprite.
Follow its AGENTS.md:
1. Check `fly auth whoami` (ask me to run `fly auth login` if needed).
2. Create and label the Sprite (`creator-agent`), install ffmpeg + Playwright Chromium + the app, and start the `studio` HTTP/MCP service on port 8080.
3. Print the direct Fly.io Dashboard Connector links for Deepgram, Pinecone, Exa, GitHub, and OpenRouter (plus optional Box/Buffer). Never put any key in chat, shell history, or files on the Sprite.
4. Connect `http://127.0.0.1:8080/mcp` (via `fly sprites proxy 8080`) or tell me how to launch the floating voice pill (`desktop/`).
```

## Two Ways to Work With Your Sprite Agent

### 1. Native MCP Tools Inside Your Coding Agent (`POST /mcp` + `SKILL.md`)
Go where you already work — **Claude Code, Codex, Antigravity, Cursor, or T3 Code** — using your own LLM subscription at **$0 extra API cost**:
- Connect `http://127.0.0.1:8080/mcp` (Streamable HTTP MCP) and load [`skills/deep-creator-sprite/SKILL.md`](skills/deep-creator-sprite/SKILL.md).
- Your agent calls 11 Sprite MCP tools (`create_cast_profile`, `get_cast_profile`, `research_topic`, `pitch_episode`, `capture_web_broll`, `produce_episode`, `get_job_status`, `reply_as_persona`, `schedule_routine`, `create_checkpoint`, `get_studio_status`) executing directly on the Fly Sprite.

### 2. Floating Desktop Voice Pill (`desktop/` + `/pill` — macOS, Windows, Linux)
A frameless, always-on-top **Skydive / MelonTOK-style floating pill** at the bottom of your screen:
- Press **`Cmd/Ctrl+Shift+Space`** (or click the mic) from any app and speak naturally.
- Streams audio to `POST /api/voice` on the Sprite → **Deepgram Nova-3** transcribes → Sprite agent runs tools (using **Claude Code, Codex, Gemini CLI, or OpenRouter**) → **Deepgram Aura-2** speaks back in your persona's voice while the pill expands upward to show the rendered **Cast Profile Card**, **3 clickable Pitches**, or **playable 9:16 Video + Cover + QA Beats**.

```sh
cd desktop && npm install
SPRITE_NAME=deep-creator-sprite npm start
```

## What the Sprite Pipeline Does

1. **In-Depth Cast Profile First:** Researches the persona's real city via **Exa**, authors `profile.json`, `passport.md`, `personality.md`, and `voice-profile.json` (verbatim Identity Lock, Voice Lock, 6 weather-matched outfits, 8+ locked personal belongings, recurring locations, and banned AI-slop guardrails), and renders a visual **`profile-card.png`** via headless Chromium.
2. **Weather-Matched Continuity:** Fetches live city weather via Open-Meteo, selects today's non-repeating outfit, and queries **Pinecone** episode memory so angles and framings never repeat.
3. **Broadcast 9:16 Mastering on Linux:** Captures chrome-free mobile **Playwright** B-roll, aligns word-level timestamps via **Deepgram Nova-3**, renders safe-zone kinetic captions + `1080×1920` editorial cover in Chromium, masters to **`-14.5 LUFS` / `<= -1.0 dBTP`** via **FFmpeg**, generates `qa-beats.png`, runs independent **Vision QA**, and snapshots a 1-second **Sprite Checkpoint**.
4. **In-Character Replies & Scheduled Routines:** Replies to TikTok / Instagram / YouTube / X comments strictly in-character using the exact same Cast Profile, and runs daily scheduled routines via Fly Sprite Automations (never publishes without your approval).

## Zero-Secret Fly.io Sprites Connectors

Every external API call is discovered at runtime from `http://sprite.internal/v1/gateway/list` (Sprites 2). Raw credentials never enter the Sprite or your desktop widget.

| Connector | Purpose |
| :--- | :--- |
| **Deepgram** | `nova-3` push-to-talk voice pill STT & zero-drift video captions + `aura-2` spoken persona replies & scratch tracks |
| **Pinecone** | Semantic Cast Bible & episode continuity memory (`llama-text-embed-v2`) |
| **Exa** | Live local news, neighborhood research, & documentary receipt URLs |
| **OpenRouter** *(or preinstalled Claude/Codex/Gemini CLI)* | Conversational agent loop, Cast Bible authoring, 5-beat scripting, Vision QA |
| **GitHub** | Authenticated Cast Bible & `LOG.md` sync |
| **Box** *(optional)* | Auto-uploads finished `final.mp4`, `cover-9x16.jpg`, `qa-beats.png`, `REVIEW.md` |
| **Buffer** *(`custom_api`, optional)* | Multi-platform draft staging |

## One-Command Setup

```sh
curl -fsSL https://raw.githubusercontent.com/hanhylee/deep-creator-sprite/main/install.sh | sh
```

Built for **Fly.io Hack-mas 2026**. MIT License.

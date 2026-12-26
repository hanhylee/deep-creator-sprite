<h1 align="center">Deep Creator Sprite</h1>

<h3 align="center">Zero-secret, $0-LLM-API-cost AI Creator Studio running on a Fly.io Sprite — driven over MCP from Claude Code, Codex, Gemini CLI, Antigravity, Cursor, or T3 Code</h3>

<p align="center">
  <b>MCP Server (`/mcp`)</b> · <b>$0 Extra LLM Spend</b> · <b>Deepgram</b> · <b>Pinecone</b> · <b>Exa</b> · <b>GitHub</b> · <b>Box</b> · <b>Playwright</b> · <b>FFmpeg</b>
</p>

---

## Why MCP-First (No Redundant Web Chat, No Extra LLM Keys)

Your existing coding agent (**Claude Code, Codex, Gemini CLI, Antigravity, Cursor, or T3 Code**) already has your frontier model subscription and multimodal vision. `deep-creator-sprite` doesn't wrap another chat box or charge you OpenRouter tokens:

- **Your coding agent** loads [`skills/deep-creator-sprite/SKILL.md`](skills/deep-creator-sprite/SKILL.md) and does **100% of the thinking** — authoring structured Cast Profiles, pitching 5-beat stories, writing Google Flow prompts, visually inspecting `qa-beats.png`, and drafting in-character social replies using your existing subscription.
- **Your Fly.io Sprite** runs **100% of the heavy Linux studio compute & zero-secret APIs** over Streamable HTTP MCP (`/mcp`): persistent Cast Bible storage, headless Playwright + Chromium (`profile-card.png`, chrome-free mobile B-roll, safe-zone kinetic captions, `1080×1920` covers), FFmpeg 8 (`-14.5 LUFS` mastering & QA contact sheets), 1-second Sprite Checkpoints, and **Sprites Connectors** (`Deepgram`, `Pinecone`, `Exa`, `GitHub`, `Box`, `Buffer`) with **zero keys on disk**.
- **Companion Media Viewer (`/`)** gives you a clean 9:16 theater to watch `final.mp4`, inspect `profile-card.png` & `qa-beats.png`, and upload Google Flow clips.

## Install with your agent

Paste this prompt into **Claude Code**, **Codex**, **Gemini CLI**, or **Antigravity** (follows [`AGENTS.md`](AGENTS.md)):

```text
Install and set up Deep Creator Sprite (https://github.com/hanhylee/deep-creator-sprite) on a Fly.io Sprite.
Follow its AGENTS.md:
1. Check `fly auth whoami` (ask me to run `fly auth login` if needed).
2. Create and label the Sprite (`creator-agent`), install ffmpeg + Playwright Chromium + the app, and start the `studio` MCP & viewer service on port 8080.
3. Give me the Fly.io Dashboard Connector links for Deepgram, Pinecone, Exa, and GitHub (plus optional Box/Buffer). Never put any key in chat, shell history, or files on the Sprite.
4. Connect `http://127.0.0.1:8080/mcp` (via `fly sprites proxy 8080`), load `skills/deep-creator-sprite/SKILL.md`, and help me create my first Cast Profile.
```

## 11 Zero-LLM MCP Tools on `/mcp`

| Tool | Runs on Sprite |
| :--- | :--- |
| `get_studio_status` | Live zero-secret Sprites Connectors, personas, and routines |
| `research_topic` | Live **Exa** web/local search + **Pinecone** continuity check |
| `save_cast_profile` | Saves structured Cast Bible (`profile.json`, `passport.md`, `personality.md`, `voice-profile.json`), renders Chromium `profile-card.png`, indexes in **Pinecone**, takes 1s **Sprite Checkpoint** |
| `get_cast_profile` | Loads full Cast Bible + live **Open-Meteo** weather + today's non-repeating outfit + **Pinecone** memory (used for both scripting & in-character comment replies) |
| `save_episode_script` | Persists 5-beat script, Google Flow prompts, and hook-only social captions |
| `capture_web_broll` | Headless **Playwright** chrome-free 9:16 mobile documentary screenshot |
| `render_episode` | **Sprite Checkpoint** + optional **Deepgram Aura-2** scratch clips + **Deepgram Nova-3** word-level ASR + Chromium safe-zone kinetic captions + `1080×1920` cover + **FFmpeg** 2-pass `-14.5 LUFS` master + `qa-beats.png` |
| `get_job_status` | Live progress, measured `audio-check` (LUFS, true peak dBTP, silences), & media URLs |
| `sync_episode` | Writes `REVIEW.md`, updates `LOG.md`, upserts **Pinecone** memory, commits via **GitHub**, uploads bundle to **Box** |
| `schedule_routine` | Registers recurring Fly Sprite routines (never auto-publishes) |
| `create_checkpoint` | 1-second Fly Sprite filesystem rollback snapshot |

## One-Command Sprite Setup

```sh
curl -fsSL https://raw.githubusercontent.com/hanhylee/deep-creator-sprite/main/install.sh | sh
```

Built for **Fly.io Hack-mas 2026**. MIT License.

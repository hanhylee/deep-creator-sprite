# AGENTS.md — Installing & Using Deep Creator Sprite

This repo is an **MCP-first, zero-LLM-API-cost Fly.io Sprite** designed to be installed and driven directly by your coding agent (**Claude Code, Codex, Gemini CLI, Antigravity, Cursor, or T3 Code**) using your existing LLM subscription.

## 1. Install on a Fly.io Sprite (an agent, no browser)

1. Verify `fly auth whoami` (ask the user to run `fly auth login` if needed; never echo tokens).
2. Create and label the Sprite:
   ```sh
   fly sprites create -o <org> deep-creator-sprite
   fly sprites labels add -o <org> creator-agent deep-creator-sprite
   ```
3. Bootstrap `ffmpeg`, Playwright Chromium, and the persistent HTTP/MCP service on port `8080`:
   ```sh
   fly sprites exec -o <org> -s deep-creator-sprite -- sh -c \
     "curl -fsSL https://raw.githubusercontent.com/hanhylee/deep-creator-sprite/main/install.sh | sh"
   ```
4. Verify `curl -sS http://127.0.0.1:8080/api/health` returns `200` with `zeroLlmApiSpendOnSprite: true`.

## 2. Connect Zero-Secret Sprites Connectors (for a person)

Never store API keys on the Sprite or in chat. Give the user the direct Fly.io Dashboard setup links scoped to label `creator-agent` (no LLM API key needed!):
- **Deepgram** (Nova-3 ASR + Aura-2 TTS): `https://fly.io/dashboard/<org>/sprites/connectors/new?type=deepgram&sprite=deep-creator-sprite`
- **Pinecone** (Per-customer isolated semantic memory): `https://fly.io/dashboard/<org>/sprites/connectors/new?type=pinecone&sprite=deep-creator-sprite`
- **OpenRouter** (Reasoning fallback, safety critic & fail-closed Vision QA): `https://fly.io/dashboard/<org>/sprites/connectors/new?type=openrouter&sprite=deep-creator-sprite`
- **Context.dev** (`custom_api`, live web search & clean Markdown scraping): `https://fly.io/dashboard/<org>/sprites/connectors/new?type=custom_api&sprite=deep-creator-sprite`
- **GitHub** (OAuth episode & log sync): `https://fly.io/dashboard/<org>/sprites/connectors/new?type=github&sprite=deep-creator-sprite`
- **Buffer** (`custom_api`, scheduled social distribution & live telemetry): `https://fly.io/dashboard/<org>/sprites/connectors/new?type=custom_api&sprite=deep-creator-sprite`
- **Nosta** (`custom_api`, Flows & Living Artifacts): `https://fly.io/dashboard/<org>/sprites/connectors/new?type=custom_api&sprite=deep-creator-sprite`
- **Box** (Optional OAuth deliverable export): `https://fly.io/dashboard/<org>/sprites/connectors/new?type=box&sprite=deep-creator-sprite`

## 3. Connect Your Coding Agent via MCP

1. Forward port `8080` locally:
   ```sh
   fly sprites proxy 8080 -o <org> -s deep-creator-sprite
   ```
2. Add Streamable HTTP MCP server `http://127.0.0.1:8080/mcp` in Claude Code, Codex, Gemini CLI, Antigravity, Cursor, or T3 Code, and load `skills/deep-creator-sprite/SKILL.md`.
3. Open `http://127.0.0.1:8080` in a browser whenever you want to watch rendered `9:16` masters, inspect `profile-card.png` / `qa-beats.png`, or upload Google Flow clips.

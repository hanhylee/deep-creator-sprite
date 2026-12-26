# AGENTS.md — Installing & Operating Deep Creator Sprite

This repository is designed to be installed and configured **by a coding agent** (Claude Code, Codex, Gemini CLI, or Antigravity) onto a **Fly.io Sprite** with **zero secrets stored on the Sprite**.

## 1. Install it on a Fly.io Sprite (an agent, no browser)

1. Confirm `flyctl` is installed (`fly version`) and authenticated (`fly auth whoami`). If not logged in, ask the user to run `fly auth login` (never copy or echo tokens into chat).
2. Ask the user for their Fly organization slug (or discover via `fly orgs list`) and desired Sprite name (default: `deep-creator-sprite`).
3. Create and label the Sprite:
   ```sh
   fly sprites create -o <org> <sprite-name>
   fly sprites labels add -o <org> creator-agent <sprite-name>
   ```
4. Bootstrap Linux media tools + Playwright Chromium + repo inside the Sprite:
   ```sh
   fly sprites exec -o <org> -s <sprite-name> -- bash -c '
     sudo apt-get update &&
     sudo apt-get install -y ffmpeg fonts-liberation fonts-dejavu-core fonts-noto-color-emoji ca-certificates &&
     git clone https://github.com/hanhylee/deep-creator-sprite.git /home/sprite/app &&
     cd /home/sprite/app &&
     bun install &&
     npx playwright install chromium &&
     sudo npx playwright install-deps chromium &&
     sprite-env services create studio --cmd /opt/s2-default/bin/bun --args run,src/server/index.ts --dir /home/sprite/app --http-port 8080
   '
   ```
5. Verify health from inside the Sprite:
   ```sh
   fly sprites exec -o <org> -s <sprite-name> -- curl -sS http://127.0.0.1:8080/api/health
   ```

## 2. Connect Sprites Connectors (an agent, for a person)

Never paste API keys into the Sprite filesystem, `.env`, or chat. Instead, print the direct Fly.io Dashboard links for the user to authorize with Sprite label `creator-agent`:

- **OpenRouter** (or sign into `claude` / `codex` / `gemini` CLI inside the Sprite for subscription billing)
- **Deepgram** (Linux word-level ASR + Aura-2 TTS): `https://fly.io/dashboard/<org>/sprites/connectors/new?type=deepgram&sprite=<sprite-name>`
- **Pinecone** (Semantic episode continuity memory): `https://fly.io/dashboard/<org>/sprites/connectors/new?type=pinecone&sprite=<sprite-name>`
- **Exa** (Live research & documentary receipts): `https://fly.io/dashboard/<org>/sprites/connectors/new?type=exa&sprite=<sprite-name>`
- **GitHub** (OAuth log/bible sync): `https://fly.io/dashboard/<org>/sprites/connectors/new?type=github&sprite=<sprite-name>`
- **Box** (Optional OAuth export): `https://fly.io/dashboard/<org>/sprites/connectors/new?type=box&sprite=<sprite-name>`

Confirm all connected services via:
```sh
fly sprites connectors list -o <org> -s <sprite-name>
```

## 3. Choose the Agent Engine (Claude Code, Codex, Gemini CLI, or OpenRouter)

Every Fly Sprite comes with `claude`, `codex`, and `gemini` preinstalled in `/opt/s2-default/bin/`.
- To use an existing subscription at $0 extra API cost, have the user run `fly sprites console -s <sprite-name>` and sign into `claude`, `codex`, or `gemini`, then select that engine in the top-right dropdown of the Studio UI (or `POST /api/engines`).
- Otherwise leave `openrouter` selected to run through the zero-secret OpenRouter Sprites Connector.

## 4. Hand off to the user (MCP + Floating Voice Pill)

Run `fly sprites proxy 8080 -o <org> -s <sprite-name>`, then offer both ways to work with it:
- **MCP inside Claude Code / Codex / Antigravity / Cursor / T3 Code:** Point your MCP client at Streamable HTTP `http://127.0.0.1:8080/mcp` and load `skills/deep-creator-sprite/SKILL.md`.
- **Floating Desktop Voice Pill (macOS / Windows / Linux):** `cd desktop && npm install && SPRITE_NAME=<sprite-name> npm start` (global hotkey `Cmd/Ctrl+Shift+Space`), or open `http://127.0.0.1:8080/pill` in a browser.
- **Full Companion Studio Web UI:** `http://127.0.0.1:8080`.

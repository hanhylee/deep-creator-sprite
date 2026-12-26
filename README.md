# Deep Creator Sprite — Open-Source Multi-Tenant UGC Creator Agent Shell on Fly.io Sprites

**Built for Fly.io Hack-mas 2026 & Context.dev Hackmas 2026.**

`deep-creator-sprite` is an open-source, creator-agnostic runtime for deploying your own persistent, multi-tenant **UGC creator and independent contractor agent** on a **Fly.io Sprite** with **zero API keys on disk**.

Drop in any Cast Bible under `cast/<persona-id>/` (or start with the bundled `cast/sample-creator/` example), activate it with `bun run cli use-cast --persona <id>`, attach zero-secret Fly.io Sprites Connectors, and brands can sign into cryptographically isolated workspaces to hold threaded discussions, negotiate quotes and usage rights, lock creative briefs, request versioned revisions, and receive broadcast-mastered `9:16` editorial cuts — with **exact microdollar usage metering** for commercial billing gateways.

---

## Architecture & Deterministic Privacy Model

Cross-customer privacy is enforced at the storage, authentication, vector, and filesystem layers — never by LLM prompts alone:

| Layer | Isolation Mechanism |
| :--- | :--- |
| **Authentication** | Scrypt password hashes + HMAC-SHA256 `HttpOnly; SameSite=Strict` cookies (`creator_session`), Bearer tokens (`auth.sqlite` with SQLite-persisted JTI revocation), OR optional HMAC-signed `X-Creator-Proxy-Auth` for external billing gateways (`data/.gateway.secret`, `0600`). Never trusts `X-Customer-Id`, query params, or request bodies. |
| **Per-Tenant State** | Physically separate `0600` SQLite WAL database per customer (`data/tenants/<customerId>/state.sqlite`) holding brand profile, threads, messages, consolidated talking points, quotes, deliverables, persistent render jobs, and audit logs. |
| **Semantic Memory** | Isolated Pinecone namespace per customer (`cust:<customerId>`) via Fly.io Sprites Pinecone Connector (`llama-text-embed-v2`). |
| **Media & Assets** | Isolated per-customer episode directory (`data/tenants/<customerId>/episodes/<slug>-v<N>/`) with path-traversal protection and authenticated range streaming. |
| **SSRF Protection** | Pre-turn URL policy scanner + DNS-verified HTTPS-only Playwright `page.route` guard blocking `sprite.internal`, `localhost`, cloud metadata (`169.254.169.254`), RFC1918, and Fly 6PN (`fdaa::/16`) on navigations, redirects, and subresources. |
| **Zero-Secret Connectors** | Every external call routes through Fly.io's Sprites Connector Gateway (`http://sprite.internal/v1/gateway/<provider>/<id>/...`): **Context.dev** (`custom_api`), **Deepgram** (Nova-3 ASR + Aura-2 TTS), **Pinecone**, **OpenRouter**, **GitHub**, **Buffer** (`custom_api`), and optional **Box**. |

---

## Bring Your Own Creator (`cast/<persona-id>/`)

Every prompt, voiceover, heartbeat, MCP profile, and Web Studio header hydrates dynamically from the active creator's Cast Bible:

- **Default:** `cast/sample-creator/` (bundled Seattle tech & urbanism sample creator).
- **Custom/Private Creators:** Place your own `profile.json`, `personality.md`, `passport.md`, `avatar-orig.jpg`, and `wardrobe/*.jpg` in `cast/<your-persona>/` (gitignored by default so private creator identities never leak into public forks) and activate via:
  ```bash
  bun run cli use-cast --persona <your-persona>
  # or set CREATOR_PERSONA_ID=<your-persona>
  ```
- **Re-render Profile Card:** `bun run cli render-card --persona <your-persona>`

---

## Independent Contractor Lifecycle

1. **Threaded Discussions & Perfect Context Layer**: Every turn is logged in `interaction_log`, automatically distilled into slot-keyed talking points (`verified_fact`, `hook_angle`, `red_line`, `commitment`, `open_question`, `visual_receipt`) with cross-category deduplication & provenance, and synced into the customer's isolated Pinecone namespace for cross-thread recall.
2. **Customer-Consent Quote State Machine**: `draft → proposed ↔ countered → accepted | declined`. The model can only `draft`, `proposed`, or `countered` — only the authenticated customer can explicitly accept a quote (`POST /api/tenant/quotes/:id/status`), locking terms immutably with `acceptedByEmail`.
3. **Service-Layer Brief Lock & Versioned Cuts**: `pitched → brief_locked → producing → in_review → revision_requested → approved`. Production requires BOTH an accepted quote AND a customer-locked brief (`409` otherwise). Revisions require concrete `revisionNotes` (`400` if empty), preserve notes across failures/restarts, and render versioned cuts (`-v1`, `-v2`, …).
4. **Evidence-Grounded Editorial Video Pipeline**:
   - Captures 2–3 heading-snapped, chrome-free mobile Playwright screenshots of the verified public HTTPS page (`captureMultiSectionWebBroll`) and extracts live DOM text BEFORE scripting.
   - Generates a skeptical, cliché-free 5-beat script grounded strictly in captured evidence + honest technical caveat, calibrated via WAV-only TTS pacing to hit the agreed duration window (`40–52s`).
   - Masters via Deepgram Nova-3 word-aligned safe-zone kinetic captions + 2-pass FFmpeg loudnorm (`-14.5 LUFS`, `<= -1.0 dBTP`, `0` dead silences) + fail-closed multimodal Vision QA before marking `in_review`.
5. **Exact Raw Microdollar Metering (`src/metering/usage.ts`)**:
   - Every chat turn and completed render job emits structured integer microdollar (`1 USD = 1_000_000`) usage events covering OpenRouter tokens, Context.dev search/scrape, Deepgram TTS/STT, Pinecone ops, and Sprite compute so any external billing gateway can meter usage transparently.
6. **Dual Interface**:
   - **Responsive 3-Column Web Studio (`/`)**: Dynamically branded from `GET /api/creator/active`, with desktop 3-column layout, mobile slide-over drawers, and 1-click isolated sandbox switching.
   - **Authenticated Streamable HTTP MCP (`/mcp`)**: Public read-only portfolio (`get_creator_profile`), customer-scoped Bearer MCP (`list_my_threads`, `talk_to_creator`, `get_my_context_layer`, `get_my_render_job`), and fail-closed owner tools (`X-Owner-Token`).

---

## Quick Start (Local or Fly.io Sprite)

```bash
bun install --ignore-scripts
bun run typecheck
bun test
bun run start
```

### Connecting Zero-Secret Sprites Connectors
Attach the following connectors in Fly.io Dashboard → Sprites → Connectors (zero tokens stored inside the Sprite):
- **Context.dev** (`custom_api`, name `context`, base URL `https://api.context.dev`, header `Authorization: Bearer <CONTEXT_DEV_API_KEY>`) — falls back cleanly to Context.dev's public endpoint when unattached.
- **Deepgram** (`deepgram`) — Nova-3 word-level ASR & Aura-2 TTS.
- **Pinecone** (`pinecone`) — per-customer isolated namespaces (`cust:<customerId>`).
- **OpenRouter** (`openrouter`) — contractor reasoning, script critic, and fail-closed Vision QA (`openai/gpt-4.1-mini`).
- **GitHub** (`github`), **Buffer** (`custom_api`), and optional **Box** (`box`).

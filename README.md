# Chloe Park — Multi-Tenant Autonomous UGC Creator & Independent Contractor on Fly.io Sprites

**Built for Fly.io Hack-mas 2026 & Context.dev Hackmas 2026.**

Chloe Park is a persistent, autonomous 21-year-old Korean-Canadian UGC creator and independent contractor running on a **Fly.io Sprite** (`deep-creator-sprite`) with **zero API keys on disk**. Brand founders sign into cryptographically isolated workspaces to hold threaded discussions, negotiate quotes and usage rights, lock structured creative briefs, request versioned revisions, and receive broadcast-mastered `9:16` editorial cuts — all backed by **deterministic per-customer privacy**.

---

## Architecture & Deterministic Privacy Model

Cross-customer privacy is enforced at the storage, authentication, vector, and filesystem layers — never by LLM prompts alone:

| Layer | Isolation Mechanism |
| :--- | :--- |
| **Authentication** | Scrypt password hashes + HMAC-SHA256 `HttpOnly; SameSite=Strict` cookies & Bearer tokens (`auth.sqlite`), with SQLite-persisted JTI revocation surviving server restarts. Never trusts `X-Customer-Id`, query params, or request bodies. |
| **Per-Tenant State** | Physically separate `0600` SQLite WAL database per customer (`data/tenants/<customerId>/state.sqlite`) holding brand profile, threads, messages, consolidated talking points, quotes, deliverables, persistent render jobs, and audit logs. |
| **Semantic Memory** | Isolated Pinecone namespace per customer (`cust:<customerId>`) via Fly.io Sprites Pinecone Connector (`llama-text-embed-v2`). |
| **Media & Assets** | Isolated per-customer episode directory (`data/tenants/<customerId>/episodes/<slug>-v<N>/`) with path-traversal protection and authenticated range streaming. |
| **SSRF Protection** | Pre-turn URL policy scanner + DNS-verified HTTPS-only Playwright `page.route` guard blocking `sprite.internal`, `localhost`, cloud metadata (`169.254.169.254`), RFC1918, and Fly 6PN (`fdaa::/16`) on navigations, redirects, and subresources. |
| **Zero-Secret Connectors** | Every external call routes through Fly.io's Sprites 2 Connector Gateway (`http://sprite.internal/v1/gateway/<provider>/<id>/...`): **Context.dev** (`custom_api`), **Deepgram** (Nova-3 ASR + Aura-2 TTS), **Pinecone**, **OpenRouter**, **GitHub**, **Buffer** (`custom_api`), and optional **Box**. |

---

## Independent Contractor Lifecycle

1. **Threaded Discussions & Perfect Context Layer**: Every turn is logged in `interaction_log`, automatically distilled into slot-keyed talking points (`verified_fact`, `hook_angle`, `red_line`, `commitment`, `open_question`, `visual_receipt`) with cross-category deduplication & provenance, and synced into the customer's isolated Pinecone namespace for seamless cross-thread recall.
2. **Customer-Consent Quote State Machine**: `draft → proposed ↔ countered → accepted | declined`. The model can only `draft`, `proposed`, or `countered` — only the authenticated customer can explicitly accept a quote (`POST /api/tenant/quotes/:id/status`), locking terms immutably with `acceptedByEmail`.
3. **Service-Layer Brief Lock & Versioned Cuts**: `pitched → brief_locked → producing → in_review → revision_requested → approved`. Production requires BOTH an accepted quote AND a customer-locked brief (`409` otherwise). Revisions require concrete `revisionNotes` (`400` if empty), preserve notes across failures/restarts, and render versioned cuts (`-v1`, `-v2`, …).
4. **Evidence-Grounded Editorial Video Pipeline**:
   - Captures 2–3 heading-snapped, chrome-free mobile Playwright screenshots of the verified public HTTPS page (`captureMultiSectionWebBroll`) and extracts live DOM text BEFORE scripting.
   - Generates a skeptical, cliché-free 5-beat script grounded strictly in captured evidence + honest technical caveat, calibrated via WAV-only TTS pacing to hit the agreed duration window (`40–52s`).
   - Renders full-bleed real Chloe Park Vancouver portrait photography (weather-matched via Open-Meteo across 10 real outfits) alternating with real webpage receipts — zero storyboard cards.
   - Masters via Deepgram Nova-3 word-aligned safe-zone kinetic captions + 2-pass FFmpeg loudnorm (`-14.5 LUFS`, `<= -1.0 dBTP`, `0` dead silences) + fail-closed multimodal Vision QA before marking `in_review`.
5. **Dual Interface**:
   - **Responsive 3-Column Web Studio (`/`)**: Desktop 3-column layout + accessible mobile slide-over `Menu` and `Context` drawers, plus 1-click isolated sandbox switching (`Brand A · Fly.io Sprites` / `Brand B · Stealth App`).
   - **Authenticated Streamable HTTP MCP (`/mcp`)**: Public read-only portfolio (`get_creator_profile`), customer-scoped Bearer MCP (`list_my_threads`, `talk_to_chloe`, `get_my_context_layer`, `get_my_render_job`), and fail-closed owner tools (`X-Owner-Token`).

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

---

## Verification Snapshot (`HEAD`)
- **Automated Tests**: `10/10` pass (`104` assertions), `0` TypeScript errors — covers auth, 401/403 fail-closed boundaries, cross-tenant 404/spoofed-header rejection, customer-consent quote immutability, brief-lock prerequisites, failure & crash-restart job recovery, talking-point category normalization & dedup, MCP isolation, JTI revocation, and SSRF guards.
- **Live Fly.io Sprite E2E**: `73/73` assertions pass (`v1` `42.3s` & `v2` `40.5s` both `-14.8 LUFS`, `-1.9 dBTP`, `0` silences, Vision QA `PASS (P0:0 P1:0 P2:0)`, live Context.dev search/scrape/heartbeat, live Pinecone + MCP isolation, post-restart JTI revocation `401` + job persistence, desktop `1440×900` + mobile `390×844` Playwright UI verification).
- **Independent Read-Only SOTA Review**: **APPROVED (`P0: 0 · P1: 0 · P2: 0`)**.

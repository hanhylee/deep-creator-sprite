# Deep Creator Sprite — Open-Source Multi-Tenant UGC Creator Agent Shell on Fly.io Sprites

**Built for Fly.io Hack-mas 2026 & Context.dev Hackmas 2026.**

> **Live Production Example:** [hirechloepark.com](https://hirechloepark.com) — a live commercial UGC creator storefront and private brand workspace powered by `deep-creator-sprite` on Fly.io Sprites, paired with a Cloudflare Workers edge gateway (Clef Flash/Clef 2 triage, Google SSO, Stripe project billing) and Nosta Flows & Living Artifacts. All runtime code, schemas, and sample assets in this repository remain 100% creator-agnostic.

`deep-creator-sprite` is an open-source, creator-agnostic runtime for deploying your own persistent, multi-tenant **UGC creator and independent contractor agent** on a **Fly.io Sprite** with **zero API keys on disk**.

Drop in any Cast Bible under `cast/<persona-id>/` (or start with the bundled `cast/sample-creator/` example), activate it with `bun run cli use-cast --persona <id>`, attach zero-secret Fly.io Sprites Connectors, and brands can sign into cryptographically isolated workspaces to hold threaded discussions, negotiate quotes and usage rights, lock creative briefs, request versioned revisions, and receive broadcast-mastered `9:16` video cuts — backed by a **modular, composable `ProductionConfig`**, **Nosta Skills / Flows / Living Artifacts**, and **exact microdollar usage metering** for external commercial billing gateways.

---

## Architecture & Deterministic Privacy Model

Cross-customer privacy is enforced at the storage, authentication, vector, and filesystem layers — never by LLM prompts alone:

| Layer | Isolation Mechanism |
| :--- | :--- |
| **Authentication** | Scrypt password hashes + HMAC-SHA256 `HttpOnly; SameSite=Strict` cookies (`creator_session`), Bearer tokens (`auth.sqlite` with SQLite-persisted JTI revocation), OR optional HMAC-signed `X-Creator-Proxy-Auth` for external edge/billing gateways (`data/.gateway.secret`, `0600`). Never trusts `X-Customer-Id`, query params, or request bodies. |
| **Per-Tenant State** | Physically separate `0600` SQLite WAL database per customer (`data/tenants/<customerId>/state.sqlite`) holding brand profile, threads, messages, consolidated talking points, quotes, deliverables, persistent render jobs, and audit logs. |
| **Semantic Memory** | Isolated Pinecone namespace per customer (`cust:<customerId>`) via Fly.io Sprites Pinecone Connector (`llama-text-embed-v2`). |
| **Media & Assets** | Isolated per-customer episode directory (`data/tenants/<customerId>/episodes/<slug>-v<N>/`) with path-traversal protection and authenticated range streaming. |
| **SSRF Protection** | Pre-turn URL policy scanner + DNS-verified HTTPS-only Playwright `page.route` guard blocking `sprite.internal`, `localhost`, cloud metadata (`169.254.169.254`), RFC1918, and Fly 6PN (`fdaa::/16`) on navigations, redirects, and subresources. |
| **Agent Brain & Safety** | Supports locked-down local **Antigravity ACP** (primary) with automatic **OpenRouter** fallback, plus an independent fresh-context **Safety & Brand-Fit Reviewer Agent** before pitching or producing any brief. |
| **Zero-Secret Connectors** | Every external call routes through Fly.io's Sprites Connector Gateway (`http://sprite.internal/v1/gateway/<provider>/<id>/...`): **Context.dev** (`custom_api`), **Nosta** (`custom_api` for Flows & Living Artifacts), **Deepgram** (Nova-3 ASR + Aura-2 TTS), **Pinecone**, **OpenRouter**, **GitHub**, **Buffer** (`custom_api`), and optional **Box** or custom video connectors. |

---

## Bring Your Own Creator (`cast/<persona-id>/`)

Every prompt, voiceover, heartbeat, MCP profile, and Web Studio header hydrates dynamically from the active creator's Cast Bible:

- **Default:** `cast/sample-creator/` (bundled Seattle tech & urbanism sample creator).
- **Custom/Private Creators:** Place your own `profile.json`, `personality.md`, `passport.md`, `avatar-orig.jpg`, `wardrobe/*.jpg`, and optional `production.json` in `cast/<your-persona>/` (gitignored by default so private creator identities never leak into public forks) and activate via:
  ```bash
  bun run cli use-cast --persona <your-persona>
  # or set CREATOR_PERSONA_ID=<your-persona>
  ```
- **Re-render Profile Card:** `bun run cli render-card --persona <your-persona>`

---

## Modular, Composable Production Config (`src/media/pipeline.ts`)

Production composition is driven by a layered `ProductionConfig` (`DEFAULT_PRODUCTION_CONFIG` → `cast/<persona>/production.json` → `CREATOR_PRODUCTION_CONFIG_JSON` → per-deliverable override) so every stage can be swapped independently without rewriting the flow:

| Stage | Swappable Options | Description |
| :--- | :--- | :--- |
| **`execution.mode`** | `local_pipeline` \| `nosta_workflow` | Run modular stages on the Sprite (synced to Nosta) **or** dispatch any registered Nosta YAML workflow (e.g. `produce_ugc_short`) via the `nosta` Sprites Connector with the brief, styling notes, and receipt URL as `values`. |
| **`aRoll.provider`** | `still_tts` \| `external_clips` \| `custom_api_video` | Self-contained portrait + Deepgram TTS, owner-uploaded real MP4 clips from an upstream studio/Nosta flow (`POST /api/owner/tenants/:cid/deliverables/:did/clips` + `assemble`), or any zero-secret `custom_api` video connector. |
| **`bRoll.provider`** | `static_sections` \| `scrolling_video` \| `external_broll` \| `none` | Chrome-free mobile Playwright PNG sections, live smooth-scrolling mobile Playwright MP4 walkthrough (`broll-live-walkthrough.mp4`) under the exact same SSRF guard, external B-roll, or none. |
| **`captions`** | `deepgram_kinetic` \| `none` | Deepgram Nova-3 word-aligned safe-zone kinetic captions (`captionY` configurable). |
| **`audio`** | `broadcast_loudnorm` \| `passthrough` | 2-pass FFmpeg `-14.5 LUFS` / `<= -1.0 dBTP` broadcast mastering + configurable ambient bed (`-36 dB`) and `80ms` crossfades. |
| **`qa.gate`** | `vision_and_audio` \| `audio_only` \| `none` | Fail-closed multimodal final-frame Vision QA + measured audio/duration/silence gate before marking `in_review`. |
| **`delivery.nostaSync`** | `true` \| `false` | Bind each render to a Nosta Flow and publish a `_nosta/kit.css` Living Artifact with uploaded media & QA contact sheet. |

---

## Independent Contractor Lifecycle

1. **Threaded Discussions & Perfect Context Layer**: Every turn is logged in `interaction_log`, distilled into slot-keyed talking points (`verified_fact`, `hook_angle`, `red_line`, `commitment`, `open_question`, `visual_receipt`) with cross-category deduplication & provenance, and synced into the customer's isolated Pinecone namespace for cross-thread recall.
2. **Customer-Consent Quote State Machine**: `draft → proposed ↔ countered → accepted | declined`. Only the authenticated customer can explicitly accept a quote (`POST /api/tenant/quotes/:id/status`), locking terms immutably with `acceptedByEmail`.
3. **Service-Layer Brief Lock & Versioned Cuts**: `pitched → brief_locked → producing → in_review → revision_requested → approved`. Production requires BOTH an accepted quote AND a customer-locked brief (`409` otherwise). Revisions require concrete `revisionNotes` (`400` if empty), preserve notes across failures/restarts, preserve approved client wardrobe styling notes, and render versioned cuts (`-v1`, `-v2`, …).
4. **Nosta Extension Skills & Workflows (`.nosta/`)**: Ships reusable `.nosta/extensions/ugc-creator/` skills (`creator-negotiation`, `ugc-ad-teardown`, `ugc-speech-and-hooks`) and `.nosta/flows/produce_brand_cut.yaml`.
5. **Exact Raw Microdollar Metering (`src/metering/usage.ts`)**: Every chat turn and completed render emits integer microdollar (`1 USD = 1_000_000`) usage events covering LLM tokens, Context.dev search/scrape, Deepgram TTS/STT, Pinecone ops, and Sprite compute.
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
- **Nosta** (`custom_api`, name `nosta`, base URL `https://app.nosta.dev`, header `Authorization: Bearer <NOSTA_API_KEY>`) — enables live Flow tracking, YAML workflow delegation, and Living Artifact publishing.
- **Deepgram** (`deepgram`) — Nova-3 word-level ASR & Aura-2 TTS.
- **Pinecone** (`pinecone`) — per-customer isolated namespaces (`cust:<customerId>`).
- **OpenRouter** (`openrouter`) — contractor reasoning fallback, script critic, and fail-closed Vision QA.
- **GitHub** (`github`), **Buffer** (`custom_api`), and optional **Box** or custom video connectors.

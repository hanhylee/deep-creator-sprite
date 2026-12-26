---
name: deep-creator-sprite
description: Run a zero-LLM-API-cost, pro-vlogger 9:16 AI Creator Studio from inside Claude Code, Codex, Gemini CLI, Antigravity, Cursor, or T3 Code backed by a Fly.io Sprite MCP server (/mcp) with zero-secret Connectors (Deepgram, Pinecone, Exa, GitHub, Box, Buffer).
---

# Deep Creator Sprite — MCP Skill

**Your coding agent (using your existing LLM subscription) does 100% of the thinking, scripting, visual QA, and in-character replies.**  
**The Fly.io Sprite (`/mcp`) does 100% of the persistent storage, Linux media compute (Playwright + Chromium + FFmpeg `-14.5 LUFS`), and zero-secret Sprites Connector calls (`Exa`, `Deepgram`, `Pinecone`, `GitHub`, `Box`, `Buffer`).**

## Step 1 — Create & Lock the Cast Profile First

Never script or reply before a structured Cast Profile exists.
1. Call `research_topic({ personaId: "cast-bibles", query: "<city> neighborhoods transit local culture" })` to ground real locations via **Exa**.
2. Author a complete `StructuredCastBible` JSON object with:
   - `id`, `displayName`, `age`, `city`, `latitude`, `longitude`, `niche`, `archetype`, `creativeReference`, `cameraOptics`
   - `neverChangeIdentityLock`: verbatim 60–90 word physical appearance lock (concrete optics, visible pores/flyaways — ban *stunning, cinematic, photorealistic, flawless*)
   - `wardrobe`: **6 weather-matched outfits** covering `sunny`, `rain`, `cold`, `overcast`, `mild`, `indoor`
   - `belongings`: **8+ locked owned items** (Smartphone model & case, Vehicle/Commute, Rain Umbrella, Everyday Jewelry, Everyday Bag, Drinkware, Sunglasses, Apartment/Room Backdrop)
   - `locations`: 6–8 real neighborhood micro-locations
   - `storyArcs`: positive-first mix (~70% uplifting/discovery/helpful wins vs ~30% calm reality checks)
   - `continuityRules` & `bannedAiSlop`
   - `voice`: verbatim `veo_voice_lock` + `deepgram_tts_voice` (`aura-2-thalia-en` / `aura-2-apollo-en`)
3. Call `save_cast_profile({ profile })` — the Sprite persists `profile.json`, `passport.md`, `personality.md`, `voice/voice-profile.json`, renders `profile-card.png` via Chromium, indexes it in **Pinecone**, and snapshots a 1-second **Sprite Checkpoint**.

## Step 2 — Pitch & Script a 5-Beat Pro-Vlogger Episode (`40–55s`)

1. Call `get_cast_profile({ personaId })` — reads live **Open-Meteo** city weather, today's weather-matched non-repeating outfit, and recent episode history.
2. Call `research_topic({ personaId, query })` — fetches live **Exa** sources and checks **Pinecone** semantic continuity memory so you never repeat topics or framings.
3. Author a 5-beat story (`95–130` spoken words total across 5 beats of `16–24` words each):
   - Beat 1: Concrete lived mid-action hook (NEVER *"Hey guys"*, *"Okay genuinely curious"*, or *"If X, stop — do not Y"*).
   - Beat 2: Real-world friction & stakes.
   - Beat 3: Documentary visual receipt grounded in a real source URL (`brollUrl`).
   - Beat 4: Deeper twist or nuance most people miss.
   - Beat 5: Earned creator landing — cut cleanly on the final beat (no forced catchphrase outro).
   - NEVER narrate visible outfits, room decor, or props aloud.
   - Write hook-only platform captions (`tiktok`, `instagram`, `youtube`, `x`) — never dump the transcript.
4. Call `save_episode_script({ personaId, script })`.

## Step 3 — Render, Visually QA, & Sync on the Sprite

1. Either upload real **Google Flow (`Omni 1.2 Flash`)** `.mp4` clips into the Companion Viewer (`mode: "uploaded-clips"`) OR run scratch voice synthesis (`mode: "scratch-tts"` using **Deepgram Aura-2** + live **Playwright** web B-roll):
   - Call `render_episode({ personaId, episodeSlug, mode })`
   - Poll `get_job_status({ jobId })` until `state === "ready"` (runs **Deepgram Nova-3** word-level ASR, Chromium safe-zone captions + `1080×1920` cover, **FFmpeg** 2-pass `-14.5 LUFS` / `<= -1.0 dBTP` mastering, `audio-check`, and `qa-beats.png`).
2. Inspect `qa-beats.png`, `cover-9x16.jpg`, and `audioCheck` (`-14` to `-15.5 LUFS`, `<= -1.0 dBTP`, `0` dead silences) directly with your own multimodal agent.
3. Call `sync_episode({ personaId, episodeSlug, qaVerdict, qaSummary, githubRepo })` to write `REVIEW.md`, update `LOG.md`, upsert memory to **Pinecone**, commit via **GitHub**, and export to **Box** (if connected). Never publish publicly without explicit owner approval.

## Step 4 — In-Character Social Replies

When drafting replies to TikTok, Instagram, YouTube, or X comments, call `get_cast_profile({ personaId, memoryQuery: viewerComment })` first, then reply strictly in-character honoring the persona's Personality Bible, live weather, owned belongings, banned AI-slop rules, and Pinecone episode callbacks.

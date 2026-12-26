---
name: deep-creator-sprite
description: Produce consistent 9:16 AI creator short-form videos, structured Cast Profiles, and in-character social replies on a zero-secret Fly.io Sprite via MCP tools.
---

# Deep Creator Sprite Skill (MCP-First Workflow)

Use the `deep-creator-sprite` MCP server (`/mcp` on your Fly.io Sprite) so your own coding agent (Claude Code, Codex, Antigravity, Cursor, or T3 Code) acts as the showrunner while the Fly Sprite runs persistent Cast Bible storage, headless Playwright/Chromium, FFmpeg `-14.5 LUFS` mastering, and zero-secret Sprites Connectors (Deepgram, Pinecone, Exa, GitHub, Box, Buffer).

## 1. Always Lock the Cast Profile First
Before pitching or producing any episode for a new persona, call `create_cast_profile` with a concrete brief (name, city, age, niche, everyday vibe). Inspect the returned `profile-card.png` and confirm:
- Verbatim `neverChangeIdentityLock` (concrete physical optics, zero "cinematic/photorealistic/flawless" fluff)
- 6 weather-matched rotating outfits
- 8+ locked personal belongings (smartphone model & case, vehicle, umbrella, jewelry, bag, drinkware, apartment backdrop)
- Banned AI-slop habits & verbatim `veo_voice_lock`

## 2. Check Live Weather + Continuity Memory Before Scripting
Call `get_cast_profile` (returns live Open-Meteo weather + today's non-repeating outfit) and `research_topic` (returns live **Exa** sources + **Pinecone** past-episode memory).
- Positive-first tone mix (~70% uplifting/helpful/discovery, ~30% calm reality checks; never two cautionary episodes back-to-back).
- Never narrate visible outfits, room decor, or props aloud.
- Never open with *"Hey guys"*, *"Okay genuinely curious"*, or *"If X, stop — do not Y"*.

## 3. Produce, Master & Verify on the Sprite
- Call `pitch_episode` for the 5-beat script + verbatim Google Flow `Omni 1.2 Flash` prompts + hook-only social captions.
- Call `capture_web_broll` on verified source URLs for chrome-free mobile documentary receipts.
- Call `produce_episode` (and poll `get_job_status`) to run **Deepgram Nova-3** word-level ASR, safe-zone kinetic captions, `1080×1920` editorial cover, **FFmpeg** 2-pass `-14.5 LUFS` mastering (`<= -1.0 dBTP`, 0 dead silences), and `qa-beats.png` / `qa-phone-360.png`.
- Always inspect `qa-beats.png` and wait for explicit human approval before publishing.

## 4. In-Character Social Replies
Use `reply_as_persona` for TikTok, Instagram, YouTube Shorts, or X replies so every response stays strictly locked to the persona's Cast Profile, live city weather, and Pinecone episode memory.

import { describe, expect, test } from "bun:test";
import { applyReplacements, buildCaptionChunks } from "../src/media/assembler.ts";
import { extractWardrobeItems, pickNextOutfit, type CastProfile } from "../src/pipeline/cast.ts";

describe("ASR caption chunking & replacements", () => {
  test("applies multi-token phrase replacements preserving trailing punctuation", () => {
    const items = [
      { text: "Use", start: 0.0, end: 0.2 },
      { text: "fly", start: 0.2, end: 0.4 },
      { text: "sprites.", start: 0.4, end: 0.7 },
    ];
    const replaced = applyReplacements(items, [{ from: "fly sprites", to: "Fly Sprites" }]);
    expect(replaced.map((x) => x.text)).toEqual(["Use", "Fly", "Sprites."]);
  });

  test("groups words into 2-3 word safe-zone chunks breaking on punctuation and >0.32s gaps", () => {
    const chunks = buildCaptionChunks([
      { text: "Zero", startMs: 0, endMs: 200 },
      { text: "keys", startMs: 220, endMs: 420 },
      { text: "on", startMs: 440, endMs: 560 },
      { text: "disk.", startMs: 580, endMs: 850 },
      { text: "Everything", startMs: 1300, endMs: 1700 },
      { text: "runs", startMs: 1720, endMs: 1950 },
    ]);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    expect(chunks[0].map((w) => w.text)).toEqual(["Zero", "keys", "on"]);
    expect(chunks[1].map((w) => w.text)).toEqual(["disk."]);
    expect(chunks[2].map((w) => w.text)).toEqual(["Everything", "runs"]);
  });
});

describe("Cast Bible wardrobe rotation", () => {
  test("extracts wardrobe items and avoids repeating yesterday's outfit", () => {
    const md = `# Test Persona\n## Rotating Wardrobe Closet\n- Day 1 — Olive Jacket: Matte olive jacket.\n- Day 2 — Navy Puffer: Matte navy puffer.\n## Other\n- Ignored`;
    const items = extractWardrobeItems(md);
    expect(items).toHaveLength(2);
    const fakeCast: CastProfile = {
      id: "test",
      dir: "/tmp/test",
      displayName: "Test",
      passportMd: md,
      personalityMd: "",
      voiceProfile: {
        persona_id: "test",
        deepgram_tts_voice: "aura-2-thalia-en",
        veo_voice_lock: "",
        target_wpm: 150,
        max_words_per_8s_clip: 20,
      },
      wardrobeRotation: items,
      hasAvatar: false,
      recentLogRows: ["| 2026-12-25 | ep01 | Day 1 — Olive Jacket | walk | positive | test | PASS |"],
      episodes: [],
    };
    expect(pickNextOutfit(fakeCast)).toContain("Day 2 — Navy Puffer");
  });
});

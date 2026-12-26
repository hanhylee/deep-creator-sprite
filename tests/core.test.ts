import { describe, expect, test } from "bun:test";
import { applyReplacements, buildCaptionChunks } from "../src/media/assembler.ts";
import {
  extractWardrobeItems,
  pickNextOutfit,
  pickOutfitForWeather,
  renderPassportMarkdown,
  type CastProfile,
  type StructuredCastBible,
} from "../src/pipeline/cast.ts";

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

describe("Structured Cast Bible & Weather-Matched Wardrobe", () => {
  test("selects weather-matched outfit while avoiding yesterday's outfit", () => {
    const bible: StructuredCastBible = {
      id: "test-creator",
      displayName: "Test Creator",
      age: 24,
      city: "Vancouver, BC",
      latitude: 49.28,
      longitude: -123.12,
      niche: "Urbanism",
      archetype: "Local vlogger",
      creativeReference: "Documentary",
      cameraOptics: "iPhone 15 Pro",
      neverChangeIdentityLock: "Locked identity.",
      wardrobe: [
        {
          id: "sunny-hoodie",
          weatherTag: "Sunny / Crisp",
          conditionKeys: ["sunny"],
          name: "Charcoal Hoodie",
          garments: "Oversized charcoal hoodie",
          setting: "Main St",
          referencePrompt: "Sunny still",
        },
        {
          id: "rain-shell",
          weatherTag: "Rainy / Cold",
          conditionKeys: ["rain", "cold"],
          name: "Matte Black Hardshell",
          garments: "Waterproof shell + clear umbrella",
          setting: "Wet SkyTrain walkway",
          referencePrompt: "Rainy still",
        },
      ],
      belongings: [
        { category: "Smartphone", spec: "Matte black iPhone", referenceNote: "Locked" },
      ],
      locations: ["Main St"],
      storyArcs: [{ name: "Gems", sharePct: 70, description: "Local gems" }],
      continuityRules: ["Never repeat yesterday's outfit"],
      bannedAiSlop: ["Never say Hey guys"],
      voice: {
        persona_id: "test-creator",
        deepgram_tts_voice: "aura-2-thalia-en",
        veo_voice_lock: "Calm voice",
        target_wpm: 150,
        max_words_per_8s_clip: 22,
      },
      createdAt: "2026-12-26T00:00:00.000Z",
    };

    const md = renderPassportMarkdown(bible);
    expect(md).toContain("Character Passport — Test Creator");
    expect(extractWardrobeItems(md)).toHaveLength(2);

    const cast: CastProfile = {
      id: bible.id,
      dir: "/tmp/test",
      displayName: bible.displayName,
      bible,
      passportMd: md,
      personalityMd: "",
      voiceProfile: bible.voice,
      wardrobeRotation: bible.wardrobe.map((w) => `${w.weatherTag} (${w.name}): ${w.garments}`),
      hasAvatar: false,
      hasProfileCard: false,
      recentLogRows: ["| 2026-12-25 | ep01 | Charcoal Hoodie | walk | positive | test | PASS |"],
      episodes: [],
    };

    const rainyPick = pickOutfitForWeather(cast, {
      city: "Vancouver, BC",
      temperatureC: 5.2,
      precipitationMm: 1.4,
      weatherCode: 61,
      condition: "rain",
      summary: "Vancouver, BC: 5.2°C, rain",
      fetchedAt: "2026-12-26T12:00:00Z",
    });
    expect(rainyPick).toContain("Matte Black Hardshell");
    expect(pickNextOutfit(cast)).toContain("Matte Black Hardshell");
  });
});

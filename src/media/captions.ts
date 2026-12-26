import fs from "node:fs/promises";
import path from "node:path";

async function getChromium() {
  const pw = await import("playwright");
  return pw.chromium;
}

export interface CaptionEvent {
  dur: number;
  words: string[];
  active: number;
}

function escapeHtml(s: string): string {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatTitleHtml(raw: string): string {
  const escaped = escapeHtml(raw.trim());
  const withAccent = escaped.replace(
    /\*([^*]+)\*/g,
    '<span class="acc">$1</span>',
  );
  return withAccent.replace(/\\n|\n/g, "<br />");
}

/**
 * Render transparent 1080x340 safe-zone kinetic caption PNG frames via headless Chromium.
 * Safe zone: x=88..910 (clears TikTok/Reels/Shorts right-rail icons and left edge).
 */
export async function renderCaptionFrames(
  events: CaptionEvent[],
  outDir: string,
): Promise<number> {
  await fs.mkdir(outDir, { recursive: true });
  const browser = await (await getChromium()).launch({ headless: true });
  try {
    const context = await browser.newContext({
      viewport: { width: 1080, height: 340 },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    await page.setContent(`<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1080px; height: 340px;
    background: transparent;
    overflow: hidden;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0 170px 0 88px;
    font-family: "Liberation Sans", "DejaVu Sans", -apple-system, BlinkMacSystemFont, sans-serif;
  }
  #wrap {
    display: inline-flex;
    flex-wrap: wrap;
    justify-content: center;
    align-items: baseline;
    gap: 10px 15px;
    padding: 16px 26px;
    border-radius: 22px;
    background: rgba(12, 12, 14, 0.74);
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
    max-width: 820px;
    text-align: center;
  }
  #wrap.empty { display: none; }
  .w {
    font-size: 54px;
    font-weight: 800;
    line-height: 1.12;
    letter-spacing: -0.02em;
    color: #FFFFFF;
    text-shadow: 0 3px 10px rgba(0,0,0,0.85);
    white-space: nowrap;
  }
  .w.active {
    color: #FFE14D;
    transform: scale(1.06);
  }
</style>
</head>
<body>
  <div id="wrap" class="empty"></div>
</body>
</html>`);

    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      await page.evaluate((payload: CaptionEvent) => {
        const wrap = document.getElementById("wrap");
        if (!wrap) return;
        if (!payload.words || payload.words.length === 0) {
          wrap.className = "empty";
          wrap.innerHTML = "";
          return;
        }
        wrap.className = "";
        wrap.innerHTML = payload.words
          .map(
            (w, idx) =>
              `<span class="w${idx === payload.active ? " active" : ""}">${w
                .replace(/&/g, "&amp;")
                .replace(/</g, "&lt;")}</span>`,
          )
          .join("");
      }, ev);
      const outPng = path.join(outDir, `cap_${String(i).padStart(4, "0")}.png`);
      await page.screenshot({ path: outPng, omitBackground: true });
    }
    return events.length;
  } finally {
    await browser.close();
  }
}

/**
 * Render an editorial 1080x1920 9:16 cover image (`cover-9x16.jpg`)
 * keeping the subject unobstructed in the upper frame and centering the
 * 3-6 word hook title in the 1:1 / 4:5 / 3:4 profile-grid safe band (y=1050..1410).
 */
export async function renderEditorialCover(params: {
  framePath?: string;
  title: string;
  kicker?: string;
  outPath: string;
  positionY?: string;
  personaName?: string;
  accentColor?: string;
}): Promise<string> {
  const kicker = (params.kicker || "").trim();
  const titleHtml = formatTitleHtml(params.title);
  const imgPosY = params.positionY || "20%";
  const plainLen = params.title.replace(/\*/g, "").trim().length;
  const fontSize = plainLen <= 18 ? 84 : plainLen <= 28 ? 74 : 64;

  let bgHtml = `<div class="fallback-bg">
    <div class="orb orb1"></div>
    <div class="orb orb2"></div>
    <div class="persona-badge">${escapeHtml(params.personaName || "DEEP CREATOR SPRITE")}</div>
  </div>`;

  if (params.framePath) {
    try {
      const bytes = await fs.readFile(params.framePath);
      const ext = path.extname(params.framePath).toLowerCase().replace(".", "");
      const mime =
        ext === "png"
          ? "image/png"
          : ext === "webp"
            ? "image/webp"
            : "image/jpeg";
      const dataUri = `data:${mime};base64,${bytes.toString("base64")}`;
      bgHtml = `<img class="bg" src="${dataUri}" />`;
    } catch {
      // fall back to styled gradient backdrop if frame file is missing
    }
  }

  const browser = await (await getChromium()).launch({ headless: true });
  try {
    const context = await browser.newContext({
      viewport: { width: 1080, height: 1920 },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    await page.setContent(`<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1080px; height: 1920px; overflow: hidden; background: #101218;
    font-family: "Liberation Sans", "DejaVu Sans", -apple-system, BlinkMacSystemFont, sans-serif;
    position: relative;
  }
  .bg {
    position: absolute; inset: 0; width: 1080px; height: 1920px;
    object-fit: cover; object-position: center ${escapeHtml(imgPosY)};
  }
  .fallback-bg {
    position: absolute; inset: 0;
    background: radial-gradient(circle at 25% 20%, #2b3a55 0%, #141824 55%, #0c0e14 100%);
  }
  .orb { position: absolute; border-radius: 999px; filter: blur(90px); opacity: 0.45; }
  .orb1 { width: 640px; height: 640px; left: -120px; top: 120px; background: #f59e0b; }
  .orb2 { width: 580px; height: 580px; right: -100px; top: 420px; background: #38bdf8; }
  .persona-badge {
    position: absolute; top: 140px; left: 50%; transform: translateX(-50%);
    padding: 14px 30px; border-radius: 999px; background: rgba(255,255,255,0.1);
    border: 1.5px solid rgba(255,255,255,0.22); color: #f8fafc;
    font-size: 28px; font-weight: 700; letter-spacing: 0.14em; text-transform: uppercase;
  }
  .scrim {
    position: absolute; inset: 0;
    background: linear-gradient(
      to bottom,
      rgba(10, 10, 14, 0.00) 0%,
      rgba(10, 10, 14, 0.00) 48%,
      rgba(10, 10, 14, 0.42) 64%,
      rgba(10, 10, 14, 0.64) 82%,
      rgba(10, 10, 14, 0.48) 100%
    );
  }
  .title-zone {
    position: absolute; left: 76px; right: 76px; top: 1050px; height: 360px;
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    gap: 18px; text-align: center;
  }
  .kicker {
    display: inline-block; padding: 10px 24px; border-radius: 999px;
    background: rgba(14, 14, 18, 0.8); border: 1.5px solid rgba(255, 255, 255, 0.22);
    color: rgba(255, 255, 255, 0.94); font-size: 26px; font-weight: 700;
    letter-spacing: 0.11em; text-transform: uppercase;
  }
  .headline-box {
    display: inline-block; padding: 24px 34px; border-radius: 28px;
    background: rgba(12, 12, 16, 0.78); border: 1.5px solid rgba(255, 255, 255, 0.16);
    box-shadow: 0 18px 44px rgba(0, 0, 0, 0.5); max-width: 928px;
  }
  .headline {
    font-size: ${fontSize}px; font-weight: 800; line-height: 1.1;
    letter-spacing: -0.025em; color: #FFFFFF; text-shadow: 0 3px 14px rgba(0,0,0,0.65);
  }
  .acc { color: #FFE14D; }
</style>
</head>
<body>
  ${bgHtml}
  <div class="scrim"></div>
  <div class="title-zone">
    ${kicker ? `<div class="kicker">${escapeHtml(kicker)}</div>` : ""}
    <div class="headline-box"><div class="headline">${titleHtml}</div></div>
  </div>
</body>
</html>`);
    await fs.mkdir(path.dirname(params.outPath), { recursive: true });
    const isPng = params.outPath.toLowerCase().endsWith(".png");
    await page.screenshot({
      path: params.outPath,
      type: isPng ? "png" : "jpeg",
      ...(isPng ? {} : { quality: 94 }),
    });
    return params.outPath;
  } finally {
    await browser.close();
  }
}

/**
 * Capture a chrome-free 9:16 documentary web B-roll clip (or PNG) inside the Sprite.
 * Hides site navbars/headers/footers and frames the receipt cleanly in the upper-middle
 * safe area (y=160..1120) above lower-third kinetic captions.
 */
export async function captureWebBroll(params: {
  url: string;
  outPngPath: string;
  highlightQuery?: string;
}): Promise<{ path: string; pageTitle: string }> {
  const browser = await (await getChromium()).launch({ headless: true });
  try {
    const context = await browser.newContext({
      viewport: { width: 540, height: 960 },
      deviceScaleFactor: 2,
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    });
    const page = await context.newPage();
    await page.goto(params.url, {
      waitUntil: "domcontentloaded",
      timeout: 20_000,
    });
    await page.waitForTimeout(1200);
    // Strip common site chrome/navbars/footers/cookie banners for documentary receipt clarity
    await page.addStyleTag({
      content: `
        header, nav, footer, [role="banner"], [role="navigation"], [role="contentinfo"],
        .cookie-banner, #cookie-banner, .navbar, .site-header, .site-footer {
          display: none !important;
        }
        body { padding-top: 28px !important; }
      `,
    });
    const pageTitle = await page.title();
    await fs.mkdir(path.dirname(params.outPngPath), { recursive: true });
    await page.screenshot({ path: params.outPngPath, fullPage: false });
    return { path: params.outPngPath, pageTitle };
  } finally {
    await browser.close();
  }
}

/**
 * Render a stylized 1080x1920 vertical scene frame for scratch/demo A-roll beats
 * when running end-to-end without uploading external Google Flow / Veo clips.
 */
export async function renderBeatCardFrame(params: {
  outPngPath: string;
  personaName: string;
  sceneLabel: string;
  outfit: string;
  beatNumber: number;
  totalBeats: number;
  hookLine: string;
  paletteIndex: number;
  avatarPath?: string;
}): Promise<string> {
  const palettes = [
    ["#1e293b", "#0f172a", "#38bdf8"],
    ["#292524", "#1c1917", "#f59e0b"],
    ["#1e1b4b", "#0f172a", "#a78bfa"],
    ["#14532d", "#052e16", "#4ade80"],
    ["#3f1d2e", "#1a0b12", "#fb7185"],
  ];
  const [c1, c2, accent] = palettes[params.paletteIndex % palettes.length];
  let avatarHtml = "";
  if (params.avatarPath) {
    try {
      const bytes = await fs.readFile(params.avatarPath);
      const ext = path.extname(params.avatarPath).toLowerCase().replace(".", "");
      const mime = ext === "png" ? "image/png" : "image/jpeg";
      avatarHtml = `<img class="avatar" src="data:${mime};base64,${bytes.toString("base64")}" />`;
    } catch {
      avatarHtml = "";
    }
  }

  const browser = await (await getChromium()).launch({ headless: true });
  try {
    const context = await browser.newContext({
      viewport: { width: 1080, height: 1920 },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    await page.setContent(`<!doctype html>
<html><head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 1080px; height: 1920px; overflow: hidden;
    background: radial-gradient(circle at 22% 18%, ${c1} 0%, ${c2} 72%);
    font-family: "Liberation Sans", "DejaVu Sans", sans-serif;
    color: #f8fafc; position: relative;
  }
  .glow {
    position: absolute; width: 700px; height: 700px; border-radius: 999px;
    background: ${accent}; opacity: 0.18; filter: blur(110px); top: 180px; left: 190px;
  }
  .top-bar {
    position: absolute; top: 96px; left: 72px; right: 72px;
    display: flex; justify-content: space-between; align-items: center;
  }
  .pill {
    padding: 12px 24px; border-radius: 999px; background: rgba(255,255,255,0.09);
    border: 1.5px solid rgba(255,255,255,0.18); font-size: 26px; font-weight: 700;
    letter-spacing: 0.08em; text-transform: uppercase;
  }
  .accent-pill { border-color: ${accent}; color: ${accent}; }
  .center-card {
    position: absolute; top: 270px; left: 72px; right: 72px;
    padding: 44px; border-radius: 36px;
    background: rgba(15, 23, 42, 0.62); border: 1.5px solid rgba(255,255,255,0.14);
    box-shadow: 0 30px 70px rgba(0,0,0,0.45);
    display: flex; flex-direction: column; gap: 26px;
  }
  .avatar-row { display: flex; align-items: center; gap: 24px; }
  .avatar {
    width: 124px; height: 124px; border-radius: 999px; object-fit: cover;
    border: 3px solid ${accent};
  }
  .avatar-fallback {
    width: 112px; height: 112px; border-radius: 999px;
    background: linear-gradient(135deg, ${accent}, #ffffff33);
    display: flex; align-items: center; justify-content: center;
    font-size: 46px; font-weight: 800; color: #0f172a;
  }
  .persona { font-size: 42px; font-weight: 800; }
  .scene { font-size: 28px; color: #cbd5e1; margin-top: 6px; }
  .outfit {
    padding: 16px 22px; border-radius: 18px; background: rgba(255,255,255,0.06);
    font-size: 26px; color: #e2e8f0; line-height: 1.4;
  }
  .quote {
    font-size: 46px; font-weight: 700; line-height: 1.24; color: #ffffff;
    border-left: 6px solid ${accent}; padding-left: 26px;
  }
  .meta {
    font-size: 24px; color: #94a3b8; letter-spacing: 0.04em;
    text-transform: uppercase;
  }
</style></head>
<body>
  <div class="glow"></div>
  <div class="top-bar">
    <div class="pill accent-pill">BEAT ${params.beatNumber} / ${params.totalBeats}</div>
    <div class="pill">SPRITE STUDIO · 9:16</div>
  </div>
  <div class="center-card">
    <div class="avatar-row">
      ${avatarHtml || `<div class="avatar-fallback">${escapeHtml(params.personaName.slice(0, 1).toUpperCase())}</div>`}
      <div>
        <div class="persona">${escapeHtml(params.personaName)}</div>
        <div class="scene">${escapeHtml(params.sceneLabel)}</div>
      </div>
    </div>
    <div class="outfit"><strong>Wardrobe Lock:</strong> ${escapeHtml(params.outfit)}</div>
    <div class="quote">${escapeHtml(params.hookLine)}</div>
    <div class="meta">Zero-Secret Fly Sprite · Deepgram Nova-3 ASR + FFmpeg -14.5 LUFS</div>
  </div>
</body></html>`);
    await fs.mkdir(path.dirname(params.outPngPath), { recursive: true });
    await page.screenshot({ path: params.outPngPath });
    return params.outPngPath;
  } finally {
    await browser.close();
  }
}

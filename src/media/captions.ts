import fs from "node:fs/promises";
import path from "node:path";
import {
  assertSafePublicUrl,
  isBlockedHostname,
  startSafeEgressProxy,
} from "../security/urlGuard.ts";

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
 * Render a 540x960 transparent PNG watermark overlay for lower-resolution review previews
 * via local headless Chromium (zero external network, zero FFmpeg drawtext/fontconfig).
 */
export async function renderPreviewWatermarkPng(params: {
  outPath: string;
  handle: string;
}): Promise<string> {
  const cleanHandle = (params.handle || "@creator").trim();
  const label = `PREVIEW · ${cleanHandle}`;
  const browser = await (await getChromium()).launch({ headless: true });
  try {
    const context = await browser.newContext({
      viewport: { width: 540, height: 960 },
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
    width: 540px; height: 960px;
    background: transparent;
    overflow: hidden;
    position: relative;
    font-family: "Liberation Sans", "DejaVu Sans", -apple-system, BlinkMacSystemFont, sans-serif;
  }
  .corner-pill {
    position: absolute;
    top: 26px;
    left: 22px;
    padding: 6px 13px;
    border-radius: 999px;
    background: rgba(10, 12, 16, 0.48);
    border: 1px solid rgba(255, 255, 255, 0.24);
    color: rgba(255, 255, 255, 0.82);
    font-size: 13px;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }
  .diag {
    position: absolute;
    left: 50%;
    top: 48%;
    transform: translate(-50%, -50%) rotate(-28deg);
    white-space: nowrap;
    font-size: 28px;
    font-weight: 800;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: rgba(255, 255, 255, 0.22);
    text-shadow: 0 2px 10px rgba(0, 0, 0, 0.35);
  }
</style>
</head>
<body>
  <div class="corner-pill">${escapeHtml(label)}</div>
  <div class="diag">${escapeHtml(label)}</div>
</body>
</html>`);
    await fs.mkdir(path.dirname(params.outPath), { recursive: true });
    await page.screenshot({ path: params.outPath, omitBackground: true });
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
async function attachPublicHttpsRouteGuard(
  page: {
    mainFrame: () => unknown;
    route: (
      url: string,
      handler: (route: {
        request: () => { url: () => string; frame: () => unknown };
        abort: (reason?: string) => Promise<void>;
        continue: () => Promise<void>;
      }) => Promise<void>,
    ) => Promise<unknown>;
  },
  mainOrigin: string,
): Promise<void> {
  // Per-capture DNS safety cache so every navigation, redirect, AND subresource enforces
  // HTTPS-only + DNS-to-public-IP verification before Chromium fetches a single byte.
  const hostSafetyCache = new Map<string, boolean>();
  await page.route("**/*", async (route) => {
    try {
      const req = route.request();
      const reqUrl = new URL(req.url());
      if (reqUrl.protocol === "data:" || reqUrl.protocol === "blob:") {
        return route.continue();
      }
      if (reqUrl.protocol !== "https:" || isBlockedHostname(reqUrl.hostname)) {
        return route.abort("blockedbyclient");
      }
      let isSubframe = false;
      try {
        isSubframe = req.frame() !== page.mainFrame();
      } catch {}
      if (isSubframe && reqUrl.origin !== mainOrigin) {
        return route.abort("blockedbyclient");
      }
      const host = reqUrl.hostname.toLowerCase();
      let safe = hostSafetyCache.get(host);
      if (safe === undefined) {
        try {
          await assertSafePublicUrl(reqUrl.toString());
          safe = true;
        } catch {
          safe = false;
        }
        hostSafetyCache.set(host, safe);
      }
      if (!safe) return route.abort("blockedbyclient");
      return route.continue();
    } catch {
      return route.abort("blockedbyclient");
    }
  });
}

export async function captureWebBroll(params: {
  url: string;
  outPngPath: string;
  highlightQuery?: string;
}): Promise<{ path: string; pageTitle: string }> {
  // Deterministic SSRF guard: block sprite.internal, localhost, private/metadata IPs
  const safeUrl = await assertSafePublicUrl(params.url);

  const egress = await startSafeEgressProxy();
  let browser: Awaited<ReturnType<Awaited<ReturnType<typeof getChromium>>["launch"]>> | null = null;
  try {
    browser = await (await getChromium()).launch({
      headless: true,
      proxy: { server: egress.url, bypass: "<-loopback>" },
      args: ["--disable-quic"],
    });
    const context = await browser.newContext({
      viewport: { width: 540, height: 960 },
      deviceScaleFactor: 2,
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    });
    const page = await context.newPage();
    await attachPublicHttpsRouteGuard(page, safeUrl.origin);
    await page.goto(safeUrl.toString(), {
      waitUntil: "domcontentloaded",
      timeout: 20_000,
    });
    // Re-check final URL after any HTTP redirects
    await assertSafePublicUrl(page.url());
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
    await browser?.close();
    await egress.close();
  }
}

export interface MultiSectionWebCapture {
  url: string;
  pageTitle: string;
  sections: Array<{
    filename: string;
    path: string;
    scrollLabel: string;
  }>;
  scrollingVideo?: {
    filename: string;
    path: string;
    durationSec: number;
  };
  visibleHeadings: string[];
  visibleExcerpt: string;
}

/**
 * Capture a chrome-free 9:16 smooth-scrolling mobile Playwright walkthrough video (MP4)
 * PLUS heading-snapped section screenshots under the exact same DNS-verified HTTPS SSRF guard.
 */
export async function captureScrollingWebBroll(params: {
  url: string;
  outDir: string;
  maxSections?: number;
  durationSec?: number;
}): Promise<MultiSectionWebCapture> {
  const safeUrl = await assertSafePublicUrl(params.url);
  await fs.mkdir(params.outDir, { recursive: true });
  const rawVideoDir = path.join(params.outDir, ".raw-video");
  await fs.mkdir(rawVideoDir, { recursive: true });

  const egress = await startSafeEgressProxy();
  let browser: Awaited<ReturnType<Awaited<ReturnType<typeof getChromium>>["launch"]>> | null = null;
  let rawVideoPath: string | null = null;
  let pageTitle = "";
  let finalUrl = safeUrl.toString();
  let visibleHeadings: string[] = [];
  let visibleExcerpt = "";
  const sections: MultiSectionWebCapture["sections"] = [];

  try {
    browser = await (await getChromium()).launch({
      headless: true,
      proxy: { server: egress.url, bypass: "<-loopback>" },
      args: ["--disable-quic"],
    });
    const context = await browser.newContext({
      viewport: { width: 540, height: 960 },
      deviceScaleFactor: 1,
      recordVideo: {
        dir: rawVideoDir,
        size: { width: 540, height: 960 },
      },
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    });
    const page = await context.newPage();
    await attachPublicHttpsRouteGuard(page, safeUrl.origin);
    await page.goto(safeUrl.toString(), {
      waitUntil: "domcontentloaded",
      timeout: 22_000,
    });
    await assertSafePublicUrl(page.url());
    finalUrl = page.url();
    await page.waitForTimeout(900);
    await page.addStyleTag({
      content: `
        header, nav, footer, [role="banner"], [role="navigation"], [role="contentinfo"],
        .cookie-banner, #cookie-banner, .navbar, .site-header, .site-footer {
          display: none !important;
        }
        body { padding-top: 24px !important; }
      `,
    });

    pageTitle = await page.title();
    const extracted = await page.evaluate(() => {
      const headingEls = Array.from(document.querySelectorAll("h1, h2, h3"));
      const headings = headingEls
        .map((el) => (el.textContent || "").replace(/\s+/g, " ").trim())
        .filter((t) => t.length >= 4 && t.length <= 140)
        .slice(0, 12);
      const headingOffsets = headingEls
        .map((el) => Math.round(el.getBoundingClientRect().top + window.scrollY))
        .filter((y) => y >= 0);
      const bodyText = (document.body?.innerText || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 2600);
      const scrollHeight = Math.max(
        document.body?.scrollHeight || 960,
        document.documentElement?.scrollHeight || 960,
      );
      return { headings, headingOffsets, bodyText, scrollHeight };
    });
    visibleHeadings = extracted.headings;
    visibleExcerpt = extracted.bodyText;

    const want = Math.min(3, Math.max(1, params.maxSections ?? 3));
    const maxScroll = Math.max(0, extracted.scrollHeight - 960);
    const ratios = maxScroll < 300 ? [0] : want === 2 ? [0, 0.45] : [0, 0.34, 0.68];
    const labels = ["hero-top", "mid-details", "lower-proof"];

    // Capture top frame then smoothly scroll through each key heading section while recording
    for (let i = 0; i < ratios.length; i++) {
      let targetY = Math.round(maxScroll * ratios[i]);
      if (i > 0 && extracted.headingOffsets.length > 0) {
        const nearest = extracted.headingOffsets.reduce((best, cur) =>
          Math.abs(cur - targetY) < Math.abs(best - targetY) ? cur : best,
        );
        if (Math.abs(nearest - targetY) < 420) {
          targetY = Math.min(maxScroll, Math.max(0, nearest - 28));
        }
      }
      if (i > 0) {
        await page.evaluate(
          async ({ toY }) => {
            const fromY = window.scrollY;
            const steps = 18;
            for (let s = 1; s <= steps; s++) {
              const p = s / steps;
              const eased = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
              window.scrollTo(0, Math.round(fromY + (toY - fromY) * eased));
              await new Promise((r) => setTimeout(r, 45));
            }
          },
          { toY: targetY },
        );
      }
      await page.waitForTimeout(750);
      const filename = `broll-${String(i + 1).padStart(2, "0")}-${labels[i] || "view"}.png`;
      const outPath = path.join(params.outDir, filename);
      await page.screenshot({ path: outPath, fullPage: false });
      sections.push({
        filename,
        path: outPath,
        scrollLabel: labels[i] || `section-${i + 1}`,
      });
    }

    const vid = page.video();
    await context.close();
    if (vid) {
      rawVideoPath = await vid.path();
    }
  } finally {
    await browser?.close();
    await egress.close();
  }

  let scrollingVideo: MultiSectionWebCapture["scrollingVideo"];
  if (rawVideoPath) {
    const outMp4Name = "broll-live-walkthrough.mp4";
    const outMp4Path = path.join(params.outDir, outMp4Name);
    const { spawn } = await import("node:child_process");
    const targetDur = Math.max(3, Math.min(12, params.durationSec ?? 6));
    const exitCode = await new Promise<number>((resolve) => {
      const proc = spawn(
        "ffmpeg",
        [
          "-y",
          "-v",
          "error",
          "-ss",
          "0.8",
          "-i",
          rawVideoPath!,
          "-t",
          String(targetDur),
          "-vf",
          "scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920,fps=30,format=yuv420p",
          "-an",
          "-c:v",
          "libx264",
          "-preset",
          "veryfast",
          "-crf",
          "20",
          "-movflags",
          "+faststart",
          outMp4Path,
        ],
        { stdio: "ignore" },
      );
      proc.on("close", (code) => resolve(code ?? 1));
      proc.on("error", () => resolve(1));
    });
    if (exitCode === 0) {
      scrollingVideo = {
        filename: outMp4Name,
        path: outMp4Path,
        durationSec: targetDur,
      };
    }
  }
  await fs.rm(rawVideoDir, { recursive: true, force: true }).catch(() => {});

  return {
    url: finalUrl,
    pageTitle,
    sections,
    scrollingVideo,
    visibleHeadings,
    visibleExcerpt,
  };
}

/**
 * Capture 2-3 chrome-free 9:16 documentary mobile screenshots across scroll sections
 * of a verified public HTTPS URL AND extract real visible page text so every spoken claim
 * is grounded in observed on-screen evidence.
 */
export async function captureMultiSectionWebBroll(params: {
  url: string;
  outDir: string;
  maxSections?: number;
}): Promise<MultiSectionWebCapture> {
  const safeUrl = await assertSafePublicUrl(params.url);
  await fs.mkdir(params.outDir, { recursive: true });

  const egress = await startSafeEgressProxy();
  let browser: Awaited<ReturnType<Awaited<ReturnType<typeof getChromium>>["launch"]>> | null = null;
  try {
    browser = await (await getChromium()).launch({
      headless: true,
      proxy: { server: egress.url, bypass: "<-loopback>" },
      args: ["--disable-quic"],
    });
    const context = await browser.newContext({
      viewport: { width: 540, height: 960 },
      deviceScaleFactor: 2,
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    });
    const page = await context.newPage();
    await attachPublicHttpsRouteGuard(page, safeUrl.origin);
    await page.goto(safeUrl.toString(), {
      waitUntil: "domcontentloaded",
      timeout: 22_000,
    });
    await assertSafePublicUrl(page.url());
    await page.waitForTimeout(1200);
    await page.addStyleTag({
      content: `
        header, nav, footer, [role="banner"], [role="navigation"], [role="contentinfo"],
        .cookie-banner, #cookie-banner, .navbar, .site-header, .site-footer {
          display: none !important;
        }
        body { padding-top: 24px !important; }
      `,
    });

    const pageTitle = await page.title();
    const extracted = await page.evaluate(() => {
      const headingEls = Array.from(document.querySelectorAll("h1, h2, h3"));
      const headings = headingEls
        .map((el) => (el.textContent || "").replace(/\s+/g, " ").trim())
        .filter((t) => t.length >= 4 && t.length <= 140)
        .slice(0, 12);
      const headingOffsets = headingEls
        .map((el) => Math.round(el.getBoundingClientRect().top + window.scrollY))
        .filter((y) => y >= 0);
      const bodyText = (document.body?.innerText || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 2600);
      const scrollHeight = Math.max(
        document.body?.scrollHeight || 960,
        document.documentElement?.scrollHeight || 960,
      );
      return { headings, headingOffsets, bodyText, scrollHeight };
    });

    const want = Math.min(3, Math.max(1, params.maxSections ?? 3));
    const maxScroll = Math.max(0, extracted.scrollHeight - 960);
    const ratios =
      maxScroll < 300
        ? [0]
        : want === 2
          ? [0, 0.45]
          : [0, 0.34, 0.68];

    const labels = ["hero-top", "mid-details", "lower-proof"];
    const sections: MultiSectionWebCapture["sections"] = [];
    for (let i = 0; i < ratios.length; i++) {
      let y = Math.round(maxScroll * ratios[i]);
      // Snap mid/lower captures to the nearest section heading top so frames never start mid-paragraph
      if (i > 0 && extracted.headingOffsets.length > 0) {
        const nearest = extracted.headingOffsets.reduce((best, cur) =>
          Math.abs(cur - y) < Math.abs(best - y) ? cur : best,
        );
        if (Math.abs(nearest - y) < 420) {
          y = Math.min(maxScroll, Math.max(0, nearest - 28));
        }
      }
      await page.evaluate((topY) => window.scrollTo(0, topY), y);
      await page.waitForTimeout(350);
      const filename = `broll-${String(i + 1).padStart(2, "0")}-${labels[i] || "view"}.png`;
      const outPath = path.join(params.outDir, filename);
      await page.screenshot({ path: outPath, fullPage: false });
      sections.push({
        filename,
        path: outPath,
        scrollLabel: labels[i] || `section-${i + 1}`,
      });
    }

    return {
      url: page.url(),
      pageTitle,
      sections,
      visibleHeadings: extracted.headings,
      visibleExcerpt: extracted.bodyText,
    };
  } finally {
    await browser?.close();
    await egress.close();
  }
}

/**
 * Render a clean, consumer-facing 1080x1920 9:16 editorial visual frame using
 * real full-bleed creator photography (ZERO internal storyboard cards, ZERO "Wardrobe Lock",
 * ZERO beat badges, ZERO developer metadata!).
 */
export async function renderEditorialPortraitFrame(params: {
  outPngPath: string;
  photoPath: string;
  objectPositionY?: string;
  zoomScale?: number;
}): Promise<string> {
  const bytes = await fs.readFile(params.photoPath);
  const ext = path.extname(params.photoPath).toLowerCase().replace(".", "");
  const mime = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
  const dataUri = `data:${mime};base64,${bytes.toString("base64")}`;
  const posY = params.objectPositionY || "18%";
  const scale = params.zoomScale ?? 1.02;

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
  html, body { width: 1080px; height: 1920px; overflow: hidden; background: #0b0d12; position: relative; }
  img.hero {
    position: absolute; inset: 0; width: 1080px; height: 1920px;
    object-fit: cover; object-position: center ${escapeHtml(posY)};
    transform: scale(${scale});
  }
  .vignette {
    position: absolute; inset: 0;
    background: linear-gradient(
      to bottom,
      rgba(0,0,0,0.06) 0%,
      rgba(0,0,0,0.0) 58%,
      rgba(0,0,0,0.34) 100%
    );
  }
</style></head>
<body>
  <img class="hero" src="${dataUri}" />
  <div class="vignette"></div>
</body></html>`);
    await fs.mkdir(path.dirname(params.outPngPath), { recursive: true });
    await page.screenshot({ path: params.outPngPath });
    return params.outPngPath;
  } finally {
    await browser.close();
  }
}

/**
 * Render a stylized 1080x1920 vertical scene frame for internal storyboard previews only.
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

export interface ProfileCardInput {
  id: string;
  displayName: string;
  age: number;
  city: string;
  niche: string;
  archetype: string;
  identityLock: string;
  voiceLock: string;
  wardrobe: Array<{ weatherTag: string; name: string; garments: string }>;
  belongings: Array<{ category: string; spec: string }>;
  locations: string[];
  continuityRules?: string[];
  avatarPath?: string;
}

/**
 * Render a rich 1400x920 dark-editorial Cast Profile Card (`profile-card.png`)
 * via headless Chromium inside the Sprite.
 */
export async function renderProfileCard(
  profile: ProfileCardInput,
  outPngPath: string,
): Promise<string> {
  let avatarHtml = `<div class="avatar-mono">${escapeHtml(
    profile.displayName
      .split(/\s+/)
      .map((w) => w[0] || "")
      .join("")
      .slice(0, 2)
      .toUpperCase(),
  )}</div>`;

  if (profile.avatarPath) {
    try {
      const bytes = await fs.readFile(profile.avatarPath);
      const ext = path.extname(profile.avatarPath).toLowerCase().replace(".", "");
      const mime = ext === "png" ? "image/png" : "image/jpeg";
      avatarHtml = `<img class="avatar-img" src="data:${mime};base64,${bytes.toString("base64")}" />`;
    } catch {
      // fall back to monogram
    }
  }

  const wardrobeHtml = profile.wardrobe
    .slice(0, 6)
    .map(
      (w) => `<div class="w-card">
        <div class="w-tag">${escapeHtml(w.weatherTag)}</div>
        <div class="w-name">${escapeHtml(w.name)}</div>
        <div class="w-desc">${escapeHtml(w.garments.slice(0, 92))}${w.garments.length > 92 ? "…" : ""}</div>
      </div>`,
    )
    .join("");

  const belongingsHtml = profile.belongings
    .slice(0, 6)
    .map(
      (b) => `<div class="b-row">
        <span class="b-cat">${escapeHtml(b.category)}</span>
        <span class="b-spec">${escapeHtml(b.spec.slice(0, 96))}${b.spec.length > 96 ? "…" : ""}</span>
      </div>`,
    )
    .join("");

  const locsHtml = profile.locations
    .slice(0, 7)
    .map((l) => `<span class="loc-pill">${escapeHtml(l)}</span>`)
    .join("");

  const rulesHtml = (profile.continuityRules ?? [])
    .slice(0, 4)
    .map((r) => `<li>${escapeHtml(r.length > 105 ? r.slice(0, 105).replace(/\s+\S*$/, "") + "…" : r)}</li>`)
    .join("");

  const browser = await (await getChromium()).launch({ headless: true });
  try {
    const context = await browser.newContext({
      viewport: { width: 1400, height: 920 },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    await page.setContent(`<!doctype html>
<html><head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 1400px; height: 920px; overflow: hidden;
    background: radial-gradient(circle at 14% 12%, #1e293b 0%, #0b0e14 68%);
    color: #eef2ff;
    font-family: "Liberation Sans", "DejaVu Sans", -apple-system, BlinkMacSystemFont, sans-serif;
    padding: 34px 38px;
    display: flex; flex-direction: column; gap: 20px;
  }
  .top {
    display: flex; align-items: center; justify-content: space-between;
    padding: 20px 24px; border-radius: 18px;
    background: rgba(18, 23, 34, 0.88); border: 1.5px solid #263248;
  }
  .id-left { display: flex; align-items: center; gap: 20px; }
  .avatar-img, .avatar-mono {
    width: 92px; height: 92px; border-radius: 999px; flex-shrink: 0;
    border: 3px solid #ffe14d; object-fit: cover;
  }
  .avatar-mono {
    background: linear-gradient(135deg, #ffe14d, #38bdf8);
    color: #0b0e14; font-size: 34px; font-weight: 800;
    display: flex; align-items: center; justify-content: center;
  }
  .name { font-size: 32px; font-weight: 800; letter-spacing: -0.02em; }
  .sub { font-size: 15px; color: #94a3b8; margin-top: 4px; }
  .meta-pills { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 8px; }
  .pill {
    font-size: 12px; font-weight: 700; padding: 4px 10px; border-radius: 999px;
    background: rgba(56, 189, 248, 0.12); color: #38bdf8;
    border: 1px solid rgba(56, 189, 248, 0.3);
  }
  .pill.gold {
    background: rgba(255, 225, 77, 0.14); color: #ffe14d;
    border-color: rgba(255, 225, 77, 0.35);
  }
  .badge-right {
    text-align: right; font-size: 12px; color: #94a3b8; letter-spacing: 0.08em;
    text-transform: uppercase;
  }
  .badge-right strong { display: block; color: #34d399; font-size: 14px; margin-top: 4px; }

  .grid { display: grid; grid-template-columns: 1.05fr 1fr; gap: 18px; flex: 1; min-height: 0; }
  .col { display: flex; flex-direction: column; gap: 14px; min-height: 0; }
  .box {
    background: rgba(18, 23, 34, 0.85); border: 1px solid #252f44;
    border-radius: 16px; padding: 16px 18px;
  }
  .box-title {
    font-size: 11px; font-weight: 800; text-transform: uppercase;
    letter-spacing: 0.09em; color: #ffe14d; margin-bottom: 8px;
  }
  .lock-text { font-size: 13.5px; line-height: 1.48; color: #e2e8f0; }
  .voice-text { font-size: 13px; line-height: 1.45; color: #cbd5e1; }
  .w-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 9px; }
  .w-card {
    background: #0e131d; border: 1px solid #222c40; border-radius: 11px;
    padding: 9px 11px;
  }
  .w-tag { font-size: 10px; font-weight: 700; color: #38bdf8; text-transform: uppercase; letter-spacing: 0.06em; }
  .w-name { font-size: 13px; font-weight: 700; color: #f8fafc; margin-top: 2px; }
  .w-desc { font-size: 11.5px; color: #94a3b8; margin-top: 3px; line-height: 1.32; }

  .b-list { display: flex; flex-direction: column; gap: 7px; }
  .b-row {
    display: grid; grid-template-columns: 128px 1fr; gap: 10px;
    font-size: 12px; padding-bottom: 6px; border-bottom: 1px solid #1d2638;
  }
  .b-row:last-child { border-bottom: none; padding-bottom: 0; }
  .b-cat { font-weight: 700; color: #f8fafc; }
  .b-spec { color: #cbd5e1; line-height: 1.32; }

  .locs { display: flex; flex-wrap: wrap; gap: 7px; }
  .loc-pill {
    font-size: 11.5px; padding: 4px 10px; border-radius: 999px;
    background: #0e131d; border: 1px solid #263248; color: #cbd5e1;
  }
  .rules-list { list-style: none; display: flex; flex-direction: column; gap: 6px; font-size: 12px; color: #cbd5e1; }
  .rules-list li { padding-left: 14px; position: relative; line-height: 1.35; }
  .rules-list li::before { content: "•"; position: absolute; left: 0; color: #34d399; font-weight: 800; }
</style></head>
<body>
  <div class="top">
    <div class="id-left">
      ${avatarHtml}
      <div>
        <div class="name">${escapeHtml(profile.displayName)}</div>
        <div class="sub">${escapeHtml(profile.archetype.length > 112 ? profile.archetype.slice(0, 112).replace(/\s+\S*$/, "") + "…" : profile.archetype)}</div>
        <div class="meta-pills">
          <span class="pill gold">CAST ID: ${escapeHtml(profile.id)}</span>
          <span class="pill">AGE ${profile.age}</span>
          <span class="pill">${escapeHtml(profile.city)}</span>
          <span class="pill">${escapeHtml(profile.niche)}</span>
        </div>
      </div>
    </div>
    <div class="badge-right">
      Deep Creator Sprite · Cast Bible
      <strong>LOCKED CONTINUITY PROFILE</strong>
    </div>
  </div>

  <div class="grid">
    <div class="col">
      <div class="box">
        <div class="box-title">Never-Change Identity Lock (Verbatim)</div>
        <div class="lock-text">${escapeHtml(profile.identityLock)}</div>
      </div>
      <div class="box">
        <div class="box-title">Voice &amp; Acoustic Lock</div>
        <div class="voice-text">${escapeHtml(profile.voiceLock)}</div>
      </div>
      <div class="box" style="flex:1">
        <div class="box-title">Personal Belongings &amp; Continuity Inventory</div>
        <div class="b-list">${belongingsHtml}</div>
      </div>
    </div>

    <div class="col">
      <div class="box">
        <div class="box-title">Weather-Matched Rotating Wardrobe (${profile.wardrobe.length} Outfits)</div>
        <div class="w-grid">${wardrobeHtml}</div>
      </div>
      ${rulesHtml ? `<div class="box" style="flex:1"><div class="box-title">Continuity &amp; Anti-Slop Guardrails</div><ul class="rules-list">${rulesHtml}</ul></div>` : ""}
      <div class="box">
        <div class="box-title">Recurring Locations</div>
        <div class="locs">${locsHtml}</div>
      </div>
    </div>
  </div>
</body></html>`);
    await fs.mkdir(path.dirname(outPngPath), { recursive: true });
    await page.screenshot({ path: outPngPath });
    return outPngPath;
  } finally {
    await browser.close();
  }
}

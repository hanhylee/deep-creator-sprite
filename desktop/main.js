const { app, BrowserWindow, globalShortcut, ipcMain, screen, session, shell } = require("electron");
const { spawn } = require("node:child_process");
const path = require("node:path");

const SPRITE_PORT = Number.parseInt(process.env.SPRITE_PORT || "8080", 10);
const SPRITE_URL = process.env.SPRITE_URL || `http://127.0.0.1:${SPRITE_PORT}`;
const SPRITE_NAME = process.env.SPRITE_NAME || "";
const SPRITE_ORG = process.env.SPRITE_ORG || "";

const COLLAPSED = { width: 392, height: 78 };
const EXPANDED = { width: 456, height: 676 };

let win = null;
let proxyProc = null;

function maybeStartSpriteProxy() {
  if (!SPRITE_NAME) return;
  const args = ["sprites", "proxy", String(SPRITE_PORT), "-s", SPRITE_NAME];
  if (SPRITE_ORG) args.push("-o", SPRITE_ORG);
  proxyProc = spawn("fly", args, { stdio: "ignore" });
  proxyProc.on("error", () => {});
}

function positionBottomCenter(width, height) {
  const display = screen.getPrimaryDisplay();
  const area = display.workArea;
  const x = Math.round(area.x + (area.width - width) / 2);
  const y = Math.round(area.y + area.height - height - 12);
  return { x, y, width, height };
}

function createPillWindow() {
  const bounds = positionBottomCenter(COLLAPSED.width, COLLAPSED.height);
  win = new BrowserWindow({
    ...bounds,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    hasShadow: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  if (process.platform === "darwin") {
    win.setAlwaysOnTop(true, "floating");
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  }

  // Allow microphone capture inside the local Sprite pill UI
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => {
    cb(permission === "media" || permission === "audioCapture");
  });

  // Open external links (like "Full Studio") in default browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: "deny" };
  });

  win.loadURL(`${SPRITE_URL.replace(/\/$/, "")}/pill`);
}

ipcMain.on("pill:set-expanded", (_ev, open) => {
  if (!win) return;
  const target = open ? EXPANDED : COLLAPSED;
  const cur = win.getBounds();
  const bottomY = cur.y + cur.height;
  const centerX = cur.x + cur.width / 2;
  const nextX = Math.round(centerX - target.width / 2);
  const nextY = Math.max(12, Math.round(bottomY - target.height));
  win.setBounds({ x: nextX, y: nextY, width: target.width, height: target.height }, true);
});

app.whenReady().then(() => {
  maybeStartSpriteProxy();
  setTimeout(createPillWindow, SPRITE_NAME ? 900 : 0);

  const hotkey = process.env.PILL_HOTKEY || "CommandOrControl+Shift+Space";
  globalShortcut.register(hotkey, () => {
    if (!win) return;
    win.showInactive();
    win.webContents.send("pill:toggle-voice");
  });
});

app.on("will-quit", () => {
  globalShortcut.unregisterAll();
  if (proxyProc) proxyProc.kill();
});

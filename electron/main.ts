// electron/main.ts — Electron main process entry for VyceAI.
// MIX-A architecture: the backend proxy runs in-process in the MAIN process on 127.0.0.1:12004.
// The renderer (BATCH E2) talks HTTP to the admin API — no IPC is used for data transport.
// Main owns: window lifecycle, tray + 5 states, single-instance lock, SIGINT/SIGTERM clean exit.

import { app, BrowserWindow, ipcMain } from "electron";
import path from "node:path";
import fsSync from "node:fs";
import { fileURLToPath } from "node:url";
import { resolveConfig, type VyceProxyConfig } from "../src/config.ts";
import { KeysStore } from "../src/store/keys.ts";
import { RotationState, type StateSnapshot } from "../src/store/state.ts";
import { startProxyServer } from "../src/proxy/server.ts";
import { createTray, type TrayState } from "./tray.ts";
import { registerMainProcessErrorDiagnostics } from "./main-process-errors.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));



let mainWindow: BrowserWindow | null = null;
let tray: TrayState | null = null;
// Set to true by the tray "Quit" path (and shutdown) so the window 'close' handler
// knows to allow a real close instead of hiding to tray.
let isQuitting = false;

/**
 * Create the main BrowserWindow. Exported so the tray "Show window" handler and the
 * macOS "activate" re-open path can reuse it.
 */
export function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1100,
    height: 720,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: "#2A2A2A",
    title: "VyceAI",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  const projectRoot = path.resolve(__dirname, "..", "..");
  const rendererPath = path.join(projectRoot, "renderer", "index.html");
  try {
    win.loadFile(rendererPath);
  } catch {
    console.error(`[vyce-main] failed to load ${rendererPath}`);
  }
  // Intercept the window close (X button): hide to tray instead of quitting.
  // isQuitting is set to true only by the explicit "Quit" paths (tray menu, shutdown, app-quit IPC).
  win.on("close", (e: Electron.Event) => {
    if (!isQuitting) {
      e.preventDefault();
      win.hide();
    }
  });
  return win;
}

/**
 * Orderly shutdown: stop the proxy server, destroy the tray, quit the app.
 * Swallows proxy errors so a stuck socket never blocks exit.
 */
async function shutdown(): Promise<void> {
  isQuitting = true;
  try {
    await proxy?.stop();
  } catch {
    /* swallow — never block exit on teardown error */
  }
  tray?.destroy();
  app.quit();
}

// Holds the started proxy so shutdown can reach it. Defined at module scope so both
// shutdown() and the app.whenReady closure can reference it.
let proxy: { server: import("node:http").Server; start: () => void; stop: () => Promise<void> } | null = null;

app.whenReady().then(() => {
  // 1. Single-instance lock —拒绝第二个实例, focus existing instead.
  const got = app.requestSingleInstanceLock();
  if (!got) {
    app.quit();
    return;
  }
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  // 2. IPC for quit — renderer calls window.vyceNative.quit() -> ipcRenderer.send("app-quit").
  ipcMain.on("app-quit", () => {
    isQuitting = true;
    app.quit();
  });

  // 3. Build config with env-var overrides (inline, per spec).
  const config: VyceProxyConfig = resolveConfig();
  if (process.env.VYCE_PORT) config.server.port = Number(process.env.VYCE_PORT) || 0;
  if (process.env.VYCE_HOST) config.server.host = process.env.VYCE_HOST;
  if (process.env.VYCE_UPSTREAM) config.upstream.baseUrl = process.env.VYCE_UPSTREAM;
  if (process.env.VYCE_TIMEOUT_MS) config.upstream.timeoutMs = Number(process.env.VYCE_TIMEOUT_MS) || 0;

  // 4 + 5. KeysStore + RotationState (keys provider reads fresh list each snapshot).
  // Resolve keys.json under app.getPath("userData") so the SAME file is used regardless of
  // how Electron is launched (dev tsx vs packaged .exe) — process.cwd() is unreliable here
  // and previously caused the admin API to write a different keys.json than the proxy read.
  const userDataKeysPath = path.join(app.getPath("userData"), "keys.json");
  // Migrate keys.json from project root to userData on first run. The project root is
  // resolved relative to __dirname (dist/electron/ in the bundled main.js), i.e. two
  // levels up. If the userData keys.json already exists, we never overwrite it.
  if (!fsSync.existsSync(userDataKeysPath)) {
    const projectRoot = path.resolve(__dirname, "..", "..");
    const oldKeysPath = path.join(projectRoot, "keys.json");
    if (fsSync.existsSync(oldKeysPath)) {
      try {
        const dir = path.dirname(userDataKeysPath);
        if (!fsSync.existsSync(dir)) fsSync.mkdirSync(dir, { recursive: true });
        fsSync.copyFileSync(oldKeysPath, userDataKeysPath);
        console.log(`[vyce-main] migrated keys.json from ${oldKeysPath} to ${userDataKeysPath}`);
      } catch (e) {
        console.error(`[vyce-main] keys.json migration failed: ${(e as Error).message}`);
      }
    }
  }
  const keysStore = new KeysStore(userDataKeysPath);
  const state = new RotationState(() => keysStore.load());

  // 6. Observe main-process failures before the proxy can receive requests. This does not
  // handle or suppress exceptions: uncaughtExceptionMonitor preserves Electron's default path.
  registerMainProcessErrorDiagnostics({
    getLogPath: () => path.join(app.getPath("userData"), "main-process-errors.log"),
    getAppVersion: () => app.getVersion(),
  });

  // 7. Start the proxy in-process. updateConfig merges patches into the live config object.
  proxy = startProxyServer({
    config,
    keysStore,
    state,
    updateConfig: (p) => Object.assign(config, p),
  });
  proxy.start();

  // 8. Create the main window.
  mainWindow = createWindow();

  // 9. Tray with snapshot getter + quit callback that stops the proxy before quitting.
  tray = createTray(mainWindow, () => state.snapshot, () => {
    isQuitting = true;
    proxy?.stop().finally(() => app.quit());
  });

  // 10. State -> tray refresh. Subscribe for event-driven refreshes, plus a 1s interval as
  //    belt-and-suspenders (cooldown counters + snapshot pill advance by the clock even when
  //    no rotation events fire).
  state.subscribe(() => tray?.refresh());
  setInterval(() => tray?.refresh(), 1000);

  // 11. Lifecycle.
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createWindow();
      tray?.refresh();
    }
  });
});

// 12. Exit handlers — SIGINT/SIGTERM trigger the same orderly shutdown as app.quit().
process.on("SIGINT", () => {
  void shutdown();
});
process.on("SIGTERM", () => {
  void shutdown();
});

// electron/preload.ts — Thin contextBridge preload.
// The renderer (BATCH E2) reaches the backend via fetch to window.vyceNative.backendUrl
// (http://127.0.0.1:12004). No data flows over IPC — this bridge only exposes constant
// connection info + a quit channel. contextIsolation is on, nodeIntegration is off.

import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("vyceNative", {
  /** Origin of the in-process proxy backend. Renderer fetches /admin/* and /v1/* here. */
  backendUrl: "http://127.0.0.1:12004",
  /** Request app quit — fires the "app-quit" IPC channel handled in main.ts. */
  quit: () => ipcRenderer.send("app-quit"),
  /** Host platform — lets the renderer branch on mac/win/linux without IPC round-trips. */
  platform: process.platform as NodeJS.Platform | string,
  /** Electron version string, for the renderer's About/help surface. */
  electronVersion: process.versions.electron,
});

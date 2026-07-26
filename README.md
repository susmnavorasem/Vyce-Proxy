# Vyce-Proxy

> Local OpenAI-compatible API proxy with multi-key rotation, failover, and an Electron tray UI.

![License: CC BY-NC 4.0](https://img.shields.io/badge/License-CC%20BY--NC%204.0-red.svg)
![Electron](https://img.shields.io/badge/Electron-33-blue.svg)
![TypeScript](https://img.shields.io/badge/TypeScript-5.7-blue.svg)
![Node](https://img.shields.io/badge/Node-%3E%3D18.17-green.svg)
![Tests: vitest](https://img.shields.io/badge/Tests-vitest-6E9F18.svg)

A local proxy engine for the Vyce AI upstream. It exposes an OpenAI-style surface (`/v1/models`, `/v1/chat/completions`, `/v1/messages`), manages a pool of API keys, round-robins between them, and automatically rotates to the next key on soft failures (429/401/403/5xx) while applying the right cooldown. Hard/fatal 4xx errors are returned to the client without burning a key. The backend has no front-end; rotation state is surfaced through a localhost-only JSON admin API consumed by an Electron UI.

The proxy server uses Node's built-in `node:http` — no extra server framework, no third-party HTTP dependency.

## Features

- OpenAI-compatible endpoints (`/v1/models`, `/v1/chat/completions`, `/v1/messages`, `/health`)
- Multi-key pool with round-robin rotation
- Automatic failover across keys on soft failures (429/401/403/5xx), never spills the first error to the client
- Per-key cooldowns with reason-aware rules: `Retry-After`-aware 429 cooldown, 7-day cooldown on auth (401/403), 15s on 5xx, 60s on network errors
- Hard-fatal (400/404/422 / `model_disabled`) returned immediately without burning a key
- SSE streaming pass-through (no buffering) for `stream:true` chat completions
- Localhost-only admin JSON API for the Electron UI: keys CRUD, state, logs, run/pause, config patches, per-model health
- Electron desktop app with system-tray icon (5 visual states: idle/running/cooling/error/paused); close-to-tray behavior
- Hard security boundary: binds to `127.0.0.1` only, no TLS, no token auth — admin API reachable only locally

## Quickstart

```bash
# 1. Install dependencies
npm install

# 2. Configure API keys (NEVER commit keys.json)
cp keys.example.json keys.json
# Edit keys.json and put your real Vyce API keys (sk-...) in the apiKey fields

# 3. Run the Electron desktop app (recommended — includes UI + in-process proxy on 127.0.0.1:12004)
npm run build           # esbuild: bundle electron/main.ts + preload.ts -> dist/electron/
npm run electron:dev    # launch the desktop app

# Or run the standalone headless proxy (no UI)
npm run dev             # tsx watch (hot reload during development)
npm start               # node dist/index.js (after a build)
npm test                # vitest run
```

### Windows desktop launch

- **Normal start:** double-click `vyceai-launcher.vbs` (or a shortcut to it). It runs the launcher without a visible terminal window.
- **Troubleshooting:** run `vyceai-launcher.bat` directly from Explorer or a terminal. The visible diagnostic route keeps errors on screen and pauses after a failure.
- **Main-process error log:** sanitized diagnostics for uncaught Electron main-process exceptions are appended to `%APPDATA%\vyce-proxy\main-process-errors.log`.
- Closing the VyceAI window with **X** hides the UI to the system tray and leaves the in-process backend running. Choose **Quit** from the tray menu for an actual shutdown.

## Configuration

### Environment variables

| Var                | Default                  | Description |
|--------------------|--------------------------|-------------|
| `VYCE_PORT`        | `12004`                 | Listen port. |
| `VYCE_HOST`        | `127.0.0.1`             | Bind host (keep `127.0.0.1` — this is the security boundary). |
| `VYCE_UPSTREAM`    | `https://vyceai.com/v1` | Vyce upstream base URL. |
| `VYCE_TIMEOUT_MS`  | `30000`                 | Per-upstream-call timeout (ms). |
| `VYCE_KEYS`        | *(unset)*                | Optional JSON array of `VyceKey` to override `keys.json` at startup. |

### keys.json

The keys store reads/writes a static JSON array of `VyceKey`:

```json
[
  { "id": "primary",     "apiKey": "sk-...",  "enabled": true, "priority": 1 },
  { "id": "free-tier-1", "apiKey": "sk-...", "enabled": true, "priority": 5 }
]
```

The file location depends on the entrypoint:

| Mode | Path | Notes |
|------|------|-------|
| Electron app | `%APPDATA%\vyce-proxy\keys.json` | `electron/main.ts` resolves it via `app.getPath("userData")`; stable across launches. On first run, the app copies a project-root `keys.json` (if any) into `userData` one-way. |
| Standalone proxy | `<cwd>/keys.json` | `src/index.ts` passes the literal `keys.json` to the store; resolved against `process.cwd()`. |

`VYCE_KEYS` (env) overrides the loaded list at startup in both modes and takes precedence over `keys.json`.

### Admin API example (curl)

```bash
# Add a key
curl -X POST http://127.0.0.1:12004/admin/keys \
  -H 'content-type: application/json' \
  -d '{"id":"free-tier-2","apiKey":"sk-XXXX","priority":10}'

# Inspect rotation state
curl http://127.0.0.1:12004/admin/state

# Reset cooldown on a key
curl -X POST http://127.0.0.1:12004/admin/keys/free-tier-2/reset
```

## Architecture

| File | Role |
|------|------|
| `src/config.ts`                  | Types, constants (`DEFAULT_CONFIG`, `UPSTREAM_MODELS`, `QUOTA_REASON_MARKERS`), pure helpers (`normalizeKey`, `maskKey`, `resolveConfig`). |
| `src/store/keys.ts`              | `KeysStore`: atomic JSON persistence of the static `VyceKey[]` list (`load`/`save`/`add`/`remove`/`update`). |
| `src/store/state.ts`             | `RotationState`: in-memory runtime state (current index, cooldowns, success counters, ring-buffer activity log). |
| `src/proxy/rotation.ts`          | Pure rotation primitives: `moveToNextIndex`, `pickCurrentIndex`, `pickNextEnabled`. |
| `src/proxy/errors.ts`            | `classifySwitch`: HTTP status + body text -> `{shouldSwitch, cooldownMs, reason, fatal}`. |
| `src/proxy/upstream.ts`          | `callVyceUpstream`: thin fetch wrapper (Authorization + Content-Type, `AbortSignal.timeout`, SSE-aware). |
| `src/proxy/failover.ts`          | `forwardWithFailover`: the rotation+failover loop (never spills first error; ring-buffer log feed). |
| `src/proxy/admin.ts`             | `handleAdmin`: JSON control API for the Electron UI (keys CRUD, state, logs, run/pause, config, models/health). |
| `src/proxy/server.ts`            | `startProxyServer`: Node HTTP server routing `/v1/*`, `/admin/*`, `/health`. Adds CORS headers to JSON emitted through `sendJson`; proxied upstream responses retain upstream headers. |
| `src/index.ts`                   | Standalone entrypoint: resolves config (env overrides), builds `KeysStore` (cwd-relative) + `RotationState`, starts the server; handles `SIGINT`/`SIGTERM`. |
| `electron/main.ts`               | Electron main process: window lifecycle, tray setup, single-instance lock, in-process proxy startup, one-way `keys.json` migration, close-to-tray, `SIGINT`/`SIGTERM` shutdown. |
| `electron/preload.ts`            | `contextBridge` preload (contextIsolation on, nodeIntegration off). Exposes `window.vyceNative = { backendUrl, quit(), platform, electronVersion }`. |
| `electron/tray.ts`               | System tray with 5 visual states (idle/running/cooling/error/paused). |
| `renderer/index.html`, `renderer/app.js` | Single-file HTML+CSS+JS renderer. Polls the admin API every 1500 ms. |
| `vyceai-launcher.vbs` / `vyceai-launcher.bat` | Normal (hidden) and diagnostic (visible) Windows launchers. |
| `scripts/bundle-electron.mjs`    | esbuild build script (`npm run build`): bundles `electron/main.ts` -> `dist/electron/main.js`, `electron/preload.ts` -> `dist/electron/preload.js`. |

### Cooldown table

| Trigger | Cooldown | Reason slug |
|---------|----------|-------------|
| `429` | `Retry-After` (max 60s), else 60s | `status_429` |
| `401` / `403` | 7 days | `status_401`/`status_403` |
| `5xx` | 15s | `status_<code>` |
| `503` + `model_disabled` | 0 (fatal) | `model_disabled` |
| body "insufficient credits" / "weekly usage limit" | 7 days | `body_<marker>` |
| `network_error` | 60s | `network_error` |

## Use cases

- Local OpenAI-compatibleproxy for the Vyce AI upstream from a desktop machine
- Rotate API keys to dodge per-key rate limits (429s)
- Automatic failover across a pool of free-tier keys without writing custom retry logic
- Desktop UI for inspecting rotation state, managing keys, and reading activity logs (Electron tray app)
- Sanitized error logs across a small fleet of local proxy instances

## Known limitations

- **Streaming-mid-stream retry is not supported.** If a streaming upstream fails AFTER headers have been sent, the proxy cannot rewind and retry on the next key — it surfaces the upstream's status and lets the partial stream play out. Non-streaming requests ARE retried.
- **No TLS, no token auth on the admin API.** The security boundary is `127.0.0.1` binding + same-origin check on admin requests. Do not bind to anything other than `127.0.0.1`.
- **keys.json migration is one-way (copy, not move).** When the Electron app migrates from project root to `userData`, the original project-root `keys.json` is left in place. Edits to the project-root copy after the first migration have no effect on the running Electron app — edit the `%APPDATA%\vyce-proxy\keys.json` copy instead.

## Roadmap

See [GitHub Issues](https://github.com/susmnavorasem/Vyce-Proxy/issues) for planned work and known tasks.

## License

Released under **Creative Commons Attribution-NonCommercial 4.0 International (CC BY-NC 4.0)**. See [LICENSE](./LICENSE) for the full legal text.

Commercial use — including integrating into commercial products, SaaS offerings, paid services, internal business tools, or redistribution as part of a paid package — requires a **commercial license**. See [COMMERCIAL-LICENSING.md](./COMMERCIAL-LICENSING.md) or contact `susmnavorasem@gmail.com`.

## Contributing

Pull requests are welcome for non-commercial use. For commercial licensing inquiries, contact `susmnavorasem@gmail.com` before submitting commercial-use contributions.

- Report bugs: [GitHub Issues](https://github.com/susmnavorasem/Vyce-Proxy/issues)
- Source: https://github.com/susmnavorasem/Vyce-Proxy


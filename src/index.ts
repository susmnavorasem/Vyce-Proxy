// src/index.ts - VyceAI proxy entrypoint. Loads config + keys, builds the rotation
// state, and starts the HTTP server. Binds to 127.0.0.1 (localhost-only boundary).

import {
  resolveConfig,
  normalizeKey,
  type VyceProxyConfig,
  type VyceKey,
} from "./config.ts";
import { KeysStore } from "./store/keys.ts";
import { RotationState } from "./store/state.ts";
import { startProxyServer } from "./proxy/server.ts";

function envInt(name: string, fallback?: number): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

function envStr(name: string, fallback?: string): string | undefined {
  const raw = process.env[name];
  return raw && raw.length > 0 ? raw : fallback;
}

async function main(): Promise<void> {
  // Resolve env overrides, then fold them into the live config object.
  const envOver: Partial<VyceProxyConfig> = {};
  const port = envInt("VYCE_PORT", undefined);
  const host = envStr("VYCE_HOST", undefined);
  if (port !== undefined || host !== undefined) {
    envOver.server = { port: port ?? 12004, host: host ?? "127.0.0.1" };
  }
  const upBase = envStr("VYCE_UPSTREAM", undefined);
  const upTimeout = envInt("VYCE_TIMEOUT_MS", undefined);
  if (upBase !== undefined || upTimeout !== undefined) {
    envOver.upstream = {
      baseUrl: upBase ?? "https://vyceai.com/v1",
      timeoutMs: upTimeout ?? 30000,
    };
  }
  const envKeysRaw = envStr("VYCE_KEYS", undefined);
  let envKeys: VyceKey[] = [];
  if (envKeysRaw) {
    try {
      const parsed = JSON.parse(envKeysRaw);
      if (Array.isArray(parsed)) {
        envKeys = parsed.map((p) => normalizeKey(p as Partial<VyceKey>));
      }
    } catch {
      console.error("[vyce-proxy] env VYCE_KEYS invalid JSON, ignoring");
    }
  }
  if (envKeys.length > 0) envOver.keys = envKeys;

  // Build the live config object (mutated in place by updateConfig).
  const config: VyceProxyConfig = resolveConfig(envOver);

  // Keys come from static keys.json, unless env VYCE_KEYS overrode them.
  const keysStore = new KeysStore("keys.json");
  const keysProvider = () => (envKeys.length > 0 ? envKeys : keysStore.load());
  const state = new RotationState(keysProvider);

  // index.ts owns the running server handle so /admin/run|pause can start/stop it.
  const handle = startProxyServer({
    config,
    keysStore,
    state,
    // Shallow-merge patch into the live config object; nested objects are merged
    // one level deep so unrelated settings survive.
    updateConfig: (patch: Partial<VyceProxyConfig>) => {
      if (patch.server) config.server = { ...config.server, ...patch.server };
      if (patch.upstream) config.upstream = { ...config.upstream, ...patch.upstream };
      if (patch.rotation) config.rotation = { ...config.rotation, ...patch.rotation };
      if (patch.keys) config.keys = patch.keys;
    },
    startServer: () => {
      // After /admin/pause freed the socket, restart it.
      handle.start();
    },
    stopServer: () => {
      void handle.stop();
    },
  });

  handle.start();

  const banner = `VyceAI proxy listening on http://${config.server.host}:${config.server.port}`;
  console.log(banner);

  const shutdown = (sig: string) => {
    console.log(`[vyce-proxy] ${sig} received, shutting down...`);
    void handle.stop().then(() => process.exit(0));
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[vyce-proxy] fatal:", err);
  process.exit(1);
});
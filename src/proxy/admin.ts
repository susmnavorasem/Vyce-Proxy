// src/proxy/admin.ts вЂ” JSON control API for the Electron UI. Node http style.
// Routes mutate keys (KeysStore) or runtime state (RotationState) and return JSON.
// localhost-only binding + best-effort same-origin check are the security boundary.

import type { IncomingMessage, ServerResponse } from "node:http";
import type { KeysStore } from "../store/keys.ts";
import type { RotationState, StateSnapshot, ActivityEvent } from "../store/state.ts";
import {
  type VyceProxyConfig,
  type VyceKey,
  maskKey,
  normalizeKey,
} from "../config.ts";

export interface AdminDeps {
  keysStore: KeysStore;
  state: RotationState;
  config: VyceProxyConfig;
  updateConfig: (patch: Partial<VyceProxyConfig>) => void;
  startServer?: () => void;
  stopServer?: () => void;
  /** Local origin host used for the same-origin check (e.g. "127.0.0.1:12004"). */
  localOrigin?: string;
}

export async function handleAdmin(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  body: Buffer,
  deps: AdminDeps,
): Promise<void> {
  // Best-effort same-origin check (localhost binding is the real protection).
  // The Electron renderer is loaded via file:// in the packaged app and via
  // the dev server / a local file in dev. A file:// origin sends an `Origin`
  // header of `null` or `file://...` to http:// fetches — both of which we
  // treat as trusted here, because the binding to 127.0.0.1 is the actual
  // security boundary (only local processes can reach this admin API).
  const localHost = deps.localOrigin ?? `${deps.config.server.host}:${deps.config.server.port}`;
  const origin = req.headers.origin;
  if (origin && origin !== "null" && !String(origin).startsWith("file://")) {
    const o = String(origin).replace(/^https?:\/\//, "").replace(/\/$/, "");
    if (o !== localHost) {
      // Allow if referer is on the same host (UI served from the proxy).
      const referer = req.headers.referer;
      const refererOk = !!referer && (() => { try { return new URL(referer).host === localHost; } catch { return false; } })();
      if (!refererOk) {
        return sendJson(res, 403, { error: { message: "forbidden: cross-origin admin request" } });
      }
    }
  }

  const method = (req.method ?? "GET").toUpperCase();
  const pathname = url.pathname;

  try {
    // ---- /admin/keys ----
    if (pathname === "/admin/keys" && method === "GET") {
      const snap = deps.state.snapshot;
      const masked = snap.keys.map(({ key, state: ks }) => ({
        ...key,
        apiKey: maskKey(key.apiKey),
        state: ks,
      }));
      return sendJson(res, 200, { keys: masked });
    }

    if (pathname === "/admin/keys" && method === "POST") {
      let parsed: any;
      try {
        parsed = JSON.parse(body.toString("utf8") || "{}");
      } catch {
        return sendJson(res, 400, { error: { message: "invalid JSON body" } });
      }
      try {
        const key = normalizeKey(parsed as Partial<VyceKey>);
        const updated = deps.keysStore.add(key);
        deps.state.pushLog({
          at: Date.now(),
          kind: "info",
          message: `admin: added key ${key.id}`,
        });
        return sendJson(res, 201, { keys: updated.map((k) => ({ ...k, apiKey: maskKey(k.apiKey) })) });
      } catch (e) {
        return sendJson(res, 400, { error: { message: (e as Error).message } });
      }
    }

    const keyMatch = pathname.match(/^\/admin\/keys\/([^/]+)$/);
    const keyAction = pathname.match(/^\/admin\/keys\/([^/]+)\/(select|reset)$/);
    const keyPatchMatch = pathname.match(/^\/admin\/keys\/([^/]+)$/);
    const keyRevealMatch = pathname.match(/^\/admin\/keys\/([^/]+)\/reveal$/);

    // ---- /admin/keys/:id/reveal ---- raw apiKey for the UI "click to reveal" feature.
    // The localhost-only binding is the security boundary; never expose beyond 127.0.0.1.
    if (keyRevealMatch && method === "GET") {
      const id = keyRevealMatch[1];
      const keys = deps.keysStore.load();
      const key = keys.find((k) => k.id === id);
      if (!key) return sendJson(res, 404, { error: { message: `key not found: ${id}` } });
      return sendJson(res, 200, { id: key.id, apiKey: key.apiKey });
    }
    if (keyAction && method === "POST") {
      const id = keyAction[1];
      const action = keyAction[2];
      if (action === "select") {
        const keys = deps.keysStore.load();
        const idx = keys.findIndex((k) => k.id === id);
        if (idx === -1) return sendJson(res, 404, { error: { message: `key not found: ${id}` } });
        deps.state.setCurrentIndex(idx);
        deps.state.pushLog({ at: Date.now(), kind: "info", message: `admin: selected key ${id} (index ${idx})` });
        return sendJson(res, 200, snapshotResponse(deps.state.snapshot));
      }
      if (action === "reset") {
        deps.state.clearCooldown(id);
        deps.state.pushLog({ at: Date.now(), kind: "info", message: `admin: reset cooldown for ${id}` });
        return sendJson(res, 200, snapshotResponse(deps.state.snapshot));
      }
    }

    if (keyMatch && method === "DELETE") {
      const id = keyMatch[1];
      const updated = deps.keysStore.remove(id);
      deps.state.pushLog({ at: Date.now(), kind: "info", message: `admin: removed key ${id}` });
      return sendJson(res, 200, { keys: updated.map((k) => ({ ...k, apiKey: maskKey(k.apiKey) })) });
    }

    if (keyPatchMatch && method === "PATCH") {
      const id = keyPatchMatch[1];
      let patch: any;
      try {
        patch = JSON.parse(body.toString("utf8") || "{}");
      } catch {
        return sendJson(res, 400, { error: { message: "invalid JSON body" } });
      }
      try {
        const updated = deps.keysStore.update(id, patch as Partial<VyceKey>);
        deps.state.pushLog({ at: Date.now(), kind: "info", message: `admin: patched key ${id}` });
        return sendJson(res, 200, { keys: updated.map((k) => ({ ...k, apiKey: maskKey(k.apiKey) })) });
      } catch (e) {
        return sendJson(res, 404, { error: { message: (e as Error).message } });
      }
    }

    // ---- /admin/state ----
    if (pathname === "/admin/state" && method === "GET") {
      const snap = deps.state.snapshot;
      return sendJson(res, 200, {
        currentIndex: snap.currentIndex,
        paused: snap.paused,
        totalRequestsServed: snap.totalRequestsServed,
        lastUpstreamLatencyMs: snap.lastUpstreamLatencyMs,
        keysCount: snap.keys.length,
        enabledCount: snap.keys.filter((k) => k.key.enabled).length,
        coolingCount: snap.keys.filter((k) => k.state.cooldownUntil > Date.now()).length,
      });
    }

    // ---- /admin/logs ----
    if (pathname === "/admin/logs" && method === "GET") {
      const limitParam = url.searchParams.get("limit");
      const n = limitParam ? Math.max(1, Math.min(500, Number.parseInt(limitParam, 10) || 50)) : 50;
      return sendJson(res, 200, { logs: deps.state.recentLogs(n) });
    }

    // ---- /admin/run | /admin/pause ----
    if (pathname === "/admin/run" && method === "POST") {
      deps.state.resume();
      deps.startServer?.();
      deps.state.pushLog({ at: Date.now(), kind: "info", message: "admin: run" });
      return sendJson(res, 200, { running: true });
    }

    if (pathname === "/admin/pause" && method === "POST") {
      deps.state.pause();
      deps.stopServer?.();
      deps.state.pushLog({ at: Date.now(), kind: "info", message: "admin: pause" });
      return sendJson(res, 200, { running: false });
    }

    // ---- /admin/config ----
    if (pathname === "/admin/config" && method === "GET") {
      return sendJson(res, 200, maskConfig(deps.config));
    }

    if (pathname === "/admin/config" && method === "PATCH") {
      let patch: any;
      try {
        patch = JSON.parse(body.toString("utf8") || "{}");
      } catch {
        return sendJson(res, 400, { error: { message: "invalid JSON body" } });
      }
      deps.updateConfig(patch as Partial<VyceProxyConfig>);
      deps.state.pushLog({ at: Date.now(), kind: "info", message: "admin: config patched" });
      return sendJson(res, 200, maskConfig(deps.config));
    }

    // ---- /admin/models/health ----
    if (pathname === "/admin/models/health" && method === "GET") {
      return sendJson(res, 200, modelsHealth(deps.state.recentLogs(500)));
    }

    // ---- unknown ----
    return sendJson(res, 404, { error: { message: "unknown admin route" } });
  } catch (e) {
    return sendJson(res, 500, { error: { message: (e as Error).message, type: "internal" } });
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const json = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(json),
    "access-control-allow-origin": "*",
  });
  res.end(json);
}

function snapshotResponse(snap: StateSnapshot): { snapshot: StateSnapshot } {
  // Mask keys before exposing.
  const masked = snap.keys.map(({ key, state }) => ({ ...key, apiKey: maskKey(key.apiKey), state }));
  return { snapshot: { ...snap, keys: masked as any } };
}

function maskConfig(cfg: VyceProxyConfig): VyceProxyConfig {
  return {
    ...cfg,
    keys: cfg.keys.map((k) => ({ ...k, apiKey: maskKey(k.apiKey) })),
  };
}

/**
 * Aggregate the activity log into a per-model health summary:
 * { model: { lastStatus, count, lastReason, lastKeyId, lastAt } }.
 */
function modelsHealth(logs: ActivityEvent[]): Record<string, {
  lastStatus: number | null;
  count: number;
  lastReason: string | null;
  lastKeyId: string | null;
  lastAt: number | null;
}> {
  const out: Record<string, {
    lastStatus: number | null;
    count: number;
    lastReason: string | null;
    lastKeyId: string | null;
    lastAt: number | null;
  }> = {};
  // logs are newest-first; iterate so we keep the newest entry per model.
  for (const e of logs) {
    const m = e.model;
    if (!m) continue;
    if (!out[m]) {
      out[m] = {
        lastStatus: e.status ?? null,
        count: 1,
        lastReason: e.reason ?? null,
        lastKeyId: e.keyId ?? null,
        lastAt: e.at,
      };
    } else {
      out[m].count += 1;
    }
  }
  return out;
}

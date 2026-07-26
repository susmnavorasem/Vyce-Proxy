// src/proxy/server.ts — the Node HTTP server. Routes /v1/* (proxy) and /admin/* (control)
// plus /health. Strips the client Authorization before forwarding (vyce uses the rotated key's
// bearer). Streaming responses are piped through untouched.

import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { pipeline, Readable } from "node:stream";
import type { KeysStore } from "../store/keys.ts";
import type { RotationState } from "../store/state.ts";
import { UPSTREAM_MODELS, type VyceProxyConfig } from "../config.ts";
import { forwardWithFailover } from "./failover.ts";
import { callVyceUpstream } from "./upstream.ts";
import { handleAdmin } from "./admin.ts";

export interface ServerDeps {
  config: VyceProxyConfig;
  keysStore: KeysStore;
  state: RotationState;
  updateConfig: (patch: Partial<VyceProxyConfig>) => void;
  startServer?: () => void;
  stopServer?: () => void;
}

export function startProxyServer(deps: ServerDeps): {
  server: http.Server;
  stop: () => Promise<void>;
  start: () => void;
} {
  const { config, keysStore, state, updateConfig } = deps;
  const port = config.server.port;
  const host = config.server.host;

  const server = http.createServer((req, res) => {
    handleRequest(req, res, deps).catch((err) => {
      try {
        state.pushLog({
          at: Date.now(),
          kind: "error",
          message: `server: unhandled error: ${(err as Error)?.message ?? String(err)}`,
        });
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: String(err), type: "internal" } }));
        }
      } catch {
        /* ignore */
      }
    });
  });

  // Graceful handling of listen errors (port already in use, permission denied, etc.).
  // Without this handler, an EADDRINUSE error would crash the Electron main process
  // as an uncaught exception, with no user feedback.
  server.on("error", (err: NodeJS.ErrnoException) => {
    const msg = `server: listen error: ${err.message}`;
    state.pushLog({ at: Date.now(), kind: "error", message: msg });
    if (err.code === "EADDRINUSE" || err.code === "EACCES") {
      console.error(`[vyce-proxy] ${err.code}: port ${port} unavailable — ${err.message}`);
    } else {
      // Unexpected error — rethrow to fail loud (don't swallow unknown failures).
      throw err;
    }
  });

  const start = () => {
    server.listen(port, host, () => {
      state.pushLog({
        at: Date.now(),
        kind: "info",
        message: `server: listening on http://${host}:${port}`,
      });
      // Best-effort console hint (server.ts owns startup logging; index.ts adds the user-facing banner).
      console.log(`[vyce-proxy] listening on http://${host}:${port}`);
    });
  };

  const stop = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
    });

  return { server, start, stop };
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ServerDeps,
): Promise<void> {
  const { config, keysStore, state, updateConfig, startServer, stopServer } = deps;
  const base = `http://${config.server.host}:${config.server.port}`;
  const url = new URL(req.url ?? "/", base);
  const method = (req.method ?? "GET").toUpperCase();
  const pathname = url.pathname;

  // ---- /health ----
  if (pathname === "/health" && method === "GET") {
    return sendJson(res, 200, {
      status: "ok",
      running: !state.isPaused(),
      port: config.server.port,
      activeKeyIndex: state.getCurrentIndex(),
      version: "1.0.0",
    });
  }

  // ---- /v1/models (static list, no upstream call) ----
  if (pathname === "/v1/models" && method === "GET") {
    return sendJson(res, 200, {
      object: "list",
      data: UPSTREAM_MODELS.map((id) => ({ id, object: "model", owned_by: "vyce" })),
    });
  }

  // ---- /v1/chat/completions & /v1/messages (proxy + failover) ----
  if ((pathname === "/v1/chat/completions" || pathname === "/v1/messages") && method === "POST") {
    if (state.isPaused()) {
      return sendJson(res, 503, { error: { message: "proxy paused", type: "server_error" } });
    }
    const body = await readBody(req);
    const model = detectModel(body);
    const streamRequested = detectStreamFlag(body);

    // Strip client Authorization + hop-by-hop before passing to failover.
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      const lk = k.toLowerCase();
      if (lk === "authorization") continue;
      if (lk === "host") continue;
      if (lk === "content-length") continue;
      if (lk === "connection" || lk === "keep-alive" || lk === "proxy-connection" || lk === "transfer-encoding") continue;
      headers[k] = Array.isArray(v) ? v.join(", ") : v;
    }

    // Map the proxy path to the upstream path:
    //  INDEX "/v1/chat/completions" -> "/chat/completions"
    //  INDEX "/v1/messages"         -> "/messages"
    const upstreamPath = pathname.replace(/^\/v1/, "");

    const abortController = new AbortController();
    const abortDownstream = () => abortController.abort();
    const abortUnexpectedResponseClose = () => {
      if (!res.writableEnded) abortController.abort();
    };
    req.once("aborted", abortDownstream);
    res.once("close", abortUnexpectedResponseClose);

    const result = await forwardWithFailover(
      {
        keys: () => keysStore.load(),
        state,
        callUpstream: callVyceUpstream,
        config,
        log: (e) => state.pushLog(e),
      },
      { path: upstreamPath, method: "POST", body, headers, model: model ?? undefined, signal: abortController.signal },
    );

    if (result.stream && result.upstreamStream) {
      // Pipe the upstream SSE stream straight through to the client.
      // KNOWN LIMITATION: if the upstream dies mid-stream, we cannot retry —
      // the client already has partial bytes. We surface the upstream status.
      res.writeHead(result.status, result.headers);
      const source = Readable.fromWeb(result.upstreamStream as any);
      pipeline(source, res, (err) => {
        if (!err) return;
        state.pushLog({
          at: Date.now(),
          kind: "error",
          message: `server: upstream stream error: ${err.message}`,
        });
        // Headers and partial SSE bytes may already be sent. Destroying only this
        // response terminates the affected request without surfacing an uncaught
        // stream error in Electron's main process.
        if (!res.destroyed) res.destroy();
      });
      return;
    }

    res.writeHead(result.status, result.headers);
    res.end(result.body);
    return;
  }

  // ---- /admin/* ----
  // Handle CORS preflight for admin routes. The renderer loads from file:// and fetches
  // http://127.0.0.1:12004/admin/* — a cross-origin request. The localhost-only binding
  // is the security boundary, so echoing "*" is safe (no remote process can reach this).
  if (method === "OPTIONS" && pathname.startsWith("/admin/")) {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
      "access-control-allow-headers": "Content-Type",
      "access-control-max-age": "86400",
    });
    res.end();
    return;
  }
  if (pathname.startsWith("/admin/")) {
    const needsBody = ["POST", "PATCH", "PUT", "DELETE"].includes(method);
    const body = needsBody ? await readBody(req) : Buffer.alloc(0);
    return handleAdmin(req, res, url, body, {
      keysStore,
      state,
      config,
      updateConfig,
      startServer,
      stopServer,
      localOrigin: `${config.server.host}:${config.server.port}`,
    });
  }

  // ---- unknown ----
  return sendJson(res, 404, { error: { message: "not found" } });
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

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) {
    chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  }
  return Buffer.concat(chunks);
}

function detectModel(body: Buffer): string | null {
  if (!body || body.length === 0) return null;
  const s = body.toString("utf8").trimStart();
  if (!s.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(s);
    if (parsed && typeof parsed === "object" && typeof parsed.model === "string") {
      return parsed.model;
    }
  } catch {
    /* ignore */
  }
  return null;
}

function detectStreamFlag(body: Buffer): boolean {
  if (!body || body.length === 0) return false;
  const s = body.toString("utf8").trimStart();
  if (!s.startsWith("{")) return false;
  try {
    const parsed = JSON.parse(s);
    if (parsed && typeof parsed === "object") return parsed.stream === true;
  } catch {
    /* ignore */
  }
  return false;
}

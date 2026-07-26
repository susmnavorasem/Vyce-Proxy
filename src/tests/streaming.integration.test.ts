// src/tests/streaming.integration.test.ts — real local upstream/proxy coverage
// for SSE timeout and post-header failure handling.

import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import os from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_CONFIG, type VyceKey, type VyceProxyConfig } from "../config.ts";
import { startProxyServer } from "../proxy/server.ts";
import { KeysStore } from "../store/keys.ts";
import { RotationState } from "../store/state.ts";

const TEST_TEMP_PREFIX = process.env.VYCE_TEST_TEMP_PREFIX ?? path.join(os.tmpdir(), "vyce-proxy-test-");
const activeServers: http.Server[] = [];
const activeTempDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(activeServers.splice(0).map(closeServer));
  await Promise.all(activeTempDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("streaming proxy integration", () => {
  it("keeps a healthy SSE body alive after the upstream header timeout window", async () => {
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: one\n\n");
      setTimeout(() => {
        res.end("data: two\n\n");
      }, 120);
    });
    const upstreamPort = await listen(upstream);

    const proxyPort = await startTestProxy(`http://127.0.0.1:${upstreamPort}`, 40);
    const response = await fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", stream: true }),
    });

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toContain("data: one\n\ndata: two\n\n");
    await expect(fetch(`http://127.0.0.1:${proxyPort}/health`)).resolves.toMatchObject({ status: 200 });
  });

  it("contains an SSE source error after headers and leaves the proxy healthy", async () => {
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: one\n\n");
      setTimeout(() => {
        res.destroy(new Error("intentional upstream SSE failure"));
      }, 20);
    });
    const upstreamPort = await listen(upstream);
    const proxyPort = await startTestProxy(`http://127.0.0.1:${upstreamPort}`, 100);
    const uncaught: unknown[] = [];
    const unhandled: unknown[] = [];
    const onUncaught = (error: unknown) => { uncaught.push(error); };
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("uncaughtException", onUncaught);
    process.on("unhandledRejection", onUnhandled);

    try {
      const response = await fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "auto", stream: true }),
      });
      await response.text().catch(() => undefined);
      await delay(50);

      expect(uncaught).toEqual([]);
      expect(unhandled).toEqual([]);
      await expect(fetch(`http://127.0.0.1:${proxyPort}/health`)).resolves.toMatchObject({ status: 200 });
    } finally {
      process.off("uncaughtException", onUncaught);
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("continues to fail over when a non-streaming upstream response misses the header timeout", async () => {
    let calls = 0;
    const upstream = http.createServer((_req, res) => {
      calls += 1;
      if (calls === 1) {
        setTimeout(() => {
          res.end(JSON.stringify({ stale: true }));
        }, 120);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const upstreamPort = await listen(upstream);
    const proxyPort = await startTestProxy(`http://127.0.0.1:${upstreamPort}`, 40, 2);

    const response = await fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", stream: false }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(calls).toBe(2);
  });

  it("fails over when a JSON body exceeds the timeout after upstream headers", async () => {
    let calls = 0;
    let firstHeadersSent = false;
    let firstBodyStarted = false;
    let secondAttemptSawOnlyHeaders = false;
    const upstream = http.createServer((req, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(200, { "content-type": "application/json" });
        res.flushHeaders();
        firstHeadersSent = true;
        setTimeout(() => {
          firstBodyStarted = true;
          res.end(JSON.stringify({ stale: true }));
        }, 160);
        return;
      }

      secondAttemptSawOnlyHeaders = firstHeadersSent && !firstBodyStarted;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const upstreamPort = await listen(upstream);
    const proxyPort = await startTestProxy(`http://127.0.0.1:${upstreamPort}`, 40, 2);

    const response = await fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", stream: false }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(calls).toBe(2);
    expect(secondAttemptSawOnlyHeaders).toBe(true);
    await expect(fetch(`http://127.0.0.1:${proxyPort}/health`)).resolves.toMatchObject({ status: 200 });
  });

  it("aborts the upstream request when the downstream client disconnects", async () => {
    let upstreamAborted = false;
    const upstream = http.createServer((req, _res) => {
      req.once("aborted", () => { upstreamAborted = true; });
    });
    const upstreamPort = await listen(upstream);
    const proxyPort = await startTestProxy(`http://127.0.0.1:${upstreamPort}`, 5_000);

    await new Promise<void>((resolve, reject) => {
      const request = http.request({
        host: "127.0.0.1",
        port: proxyPort,
        path: "/v1/chat/completions",
        method: "POST",
        headers: { "content-type": "application/json" },
      });
      request.once("error", () => resolve());
      request.once("finish", () => setTimeout(() => request.destroy(), 25));
      request.once("close", () => resolve());
      request.once("error", reject);
      request.end(JSON.stringify({ model: "auto", stream: false }));
    });

    await waitUntil(() => upstreamAborted, 250);
    expect(upstreamAborted).toBe(true);
    await expect(fetch(`http://127.0.0.1:${proxyPort}/health`)).resolves.toMatchObject({ status: 200 });
  });
});

async function startTestProxy(baseUrl: string, timeoutMs: number, maxFailoverAttempts = 1): Promise<number> {
  const directory = await mkdtemp(TEST_TEMP_PREFIX);
  activeTempDirectories.push(directory);
  const keysStore = new KeysStore(path.join(directory, "keys.json"));
  const keys: VyceKey[] = Array.from({ length: maxFailoverAttempts }, (_, index) => ({
    id: `key-${index + 1}`,
    apiKey: `sk-test-${index + 1}`,
    enabled: true,
    priority: index + 1,
    addedAt: 0,
  }));
  keysStore.save(keys);

  const config: VyceProxyConfig = {
    server: { host: "127.0.0.1", port: 0 },
    upstream: { ...DEFAULT_CONFIG.upstream, baseUrl, timeoutMs },
    rotation: { ...DEFAULT_CONFIG.rotation, maxFailoverAttempts },
    keys: [],
  };
  const state = new RotationState(() => keysStore.load());
  const proxy = startProxyServer({
    config,
    keysStore,
    state,
    updateConfig: () => undefined,
  });
  activeServers.push(proxy.server);
  proxy.start();
  await onceListening(proxy.server);
  return (proxy.server.address() as { port: number }).port;
}

function listen(server: http.Server): Promise<number> {
  activeServers.push(server);
  server.listen(0, "127.0.0.1");
  return onceListening(server).then(() => (server.address() as { port: number }).port);
}

function onceListening(server: http.Server): Promise<void> {
  if (server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
}

function closeServer(server: http.Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await delay(10);
}

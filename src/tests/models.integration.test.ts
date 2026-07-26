// src/tests/models.integration.test.ts — local HTTP coverage for static model discovery.

import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG, type VyceProxyConfig } from "../config.ts";
import { startProxyServer } from "../proxy/server.ts";
import { KeysStore } from "../store/keys.ts";
import { RotationState } from "../store/state.ts";

const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(closeServer));
});

describe("static model discovery", () => {
  it("returns gemini-3.6-flash from GET /v1/models", async () => {
    const proxyPort = await startTestProxy();

    const response = await fetch(`http://127.0.0.1:${proxyPort}/v1/models`);

    expect(response.status).toBe(200);
    const body = await response.json() as { data: Array<{ id: string }> };
    expect(body.data.map((model) => model.id)).toContain("gemini-3.6-flash");
  });
});

async function startTestProxy(): Promise<number> {
  const config: VyceProxyConfig = {
    ...DEFAULT_CONFIG,
    server: { host: "127.0.0.1", port: 0 },
  };
  const keysStore = new KeysStore(path.join(os.tmpdir(), "vyce-model-discovery-keys.json"));
  const proxy = startProxyServer({
    config,
    keysStore,
    state: new RotationState(() => keysStore.load()),
    updateConfig: () => undefined,
  });
  servers.push(proxy.server);
  proxy.start();
  await onceListening(proxy.server);
  return (proxy.server.address() as { port: number }).port;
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

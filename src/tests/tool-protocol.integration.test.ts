// src/tests/tool-protocol.integration.test.ts вЂ” OpenAI tool protocol passthrough
// coverage using only local HTTP servers. No real VyceAI requests are made.

import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import os from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_CONFIG, type VyceKey, type VyceProxyConfig } from "../config.ts";
import { startProxyServer } from "../proxy/server.ts";
import { KeysStore } from "../store/keys.ts";
import { RotationState } from "../store/state.ts";

const TEMP_PREFIX = path.join(os.tmpdir(), "vyce-tool-protocol-");
const servers: http.Server[] = [];
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(closeServer));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("OpenAI tool protocol passthrough", () => {
  it("preserves tool definitions and a role=tool continuation without rewriting", async () => {
    const received: unknown[] = [];
    const upstream = http.createServer(async (req, res) => {
      received.push(JSON.parse(await readRequestBody(req)));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "chatcmpl-local",
        object: "chat.completion",
        choices: [{
          index: 0,
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{
              id: "call_local",
              type: "function",
              function: { name: "read_probe", arguments: "{\"path\":\"probe.txt\"}" },
            }],
          },
        }],
      }));
    });
    const upstreamPort = await listen(upstream);
    const proxyPort = await startTestProxy(`http://127.0.0.1:${upstreamPort}`);
    const tool = {
      type: "function",
      function: {
        name: "read_probe",
        description: "Read a sandbox probe.",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
    };
    const request = {
      model: "mimo-v2.5-pro",
      messages: [{ role: "user", content: "Use the tool." }],
      tools: [tool],
      tool_choice: { type: "function", function: { name: "read_probe" } },
      parallel_tool_calls: false,
    };

    const first = await fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request),
    });
    expect(first.status).toBe(200);
    const firstBody = await first.json() as any;
    expect(firstBody.choices[0].message.tool_calls[0]).toMatchObject({
      id: "call_local", type: "function", function: { name: "read_probe" },
    });

    const continuation = {
      ...request,
      messages: [
        ...request.messages,
        firstBody.choices[0].message,
        { role: "tool", tool_call_id: "call_local", content: "PROBE_TOKEN=OK" },
      ],
    };
    const second = await fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(continuation),
    });
    expect(second.status).toBe(200);

    expect(received).toEqual([request, continuation]);
  });

  it("passes fragmented streaming tool-call deltas and [DONE] through unchanged", async () => {
    const sse = [
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_stream","type":"function","function":{"name":"read_probe","arguments":"{\\\"path\\\":\\\"pr"}}]}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"obe.txt\\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sse);
    });
    const upstreamPort = await listen(upstream);
    const proxyPort = await startTestProxy(`http://127.0.0.1:${upstreamPort}`);
    const response = await fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-5", stream: true, tools: [{ type: "function", function: { name: "read_probe", parameters: { type: "object" } } }] }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    await expect(response.text()).resolves.toBe(sse);
  });
});

async function startTestProxy(baseUrl: string): Promise<number> {
  const directory = await mkdtemp(TEMP_PREFIX);
  directories.push(directory);
  const store = new KeysStore(path.join(directory, "keys.json"));
  const key: VyceKey = { id: "test", apiKey: "sk-test", enabled: true, priority: 1, addedAt: 0 };
  store.save([key]);
  const config: VyceProxyConfig = {
    server: { host: "127.0.0.1", port: 0 },
    upstream: { ...DEFAULT_CONFIG.upstream, baseUrl },
    rotation: { ...DEFAULT_CONFIG.rotation, maxFailoverAttempts: 1 },
    keys: [],
  };
  const proxy = startProxyServer({ config, keysStore: store, state: new RotationState(() => store.load()), updateConfig: () => undefined });
  servers.push(proxy.server);
  proxy.start();
  await onceListening(proxy.server);
  return (proxy.server.address() as { port: number }).port;
}

function listen(server: http.Server): Promise<number> {
  servers.push(server);
  server.listen(0, "127.0.0.1");
  return onceListening(server).then(() => (server.address() as { port: number }).port);
}

function onceListening(server: http.Server): Promise<void> {
  if (server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
}

async function readRequestBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function closeServer(server: http.Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

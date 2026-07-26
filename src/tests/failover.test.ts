// src/tests/failover.test.ts — covers forwardWithFailover end-to-end with a
// dependency-injected fake upstream. NO real network calls.

import { describe, it, expect } from "vitest";
import { forwardWithFailover, type FailoverDeps, type ForwardArgs } from "../proxy/failover.ts";
import type { RotationState } from "../store/state.ts";
import type { VyceKey, VyceProxyConfig } from "../config.ts";
import { DEFAULT_CONFIG } from "../config.ts";
import type { UpstreamCallOptions, VyceUpstreamResponse } from "../proxy/upstream.ts";
import type { ActivityEvent } from "../store/state.ts";

// ---- fakes ----

interface FakeStateOpts {
  initialIndex?: number;
  cooling?: Set<string>;
  disabled?: Set<string>;
}

function makeFakeState(opts: FakeStateOpts = {}): RotationState & {
  coolingNow: Set<string>;
  disabledNow: Set<string>;
  used: Map<string, number>;
  disableCalls: Array<{ id: string; ms: number; reason: string }>;
  index: number;
} {
  const coolingNow = new Set(opts.cooling ?? []);
  const disabledNow = new Set(opts.disabled ?? []);
  const used = new Map<string, number>();
  const disableCalls: Array<{ id: string; ms: number; reason: string }> = [];
  let index = opts.initialIndex ?? 0;
  const fake = {
    getCurrentIndex: () => index,
    setCurrentIndex: (i: number) => { index = i; },
    isCooling: (id: string) => coolingNow.has(id),
    recordUse: (id: string, latencyMs: number) => { used.set(id, (used.get(id) ?? 0) + 1); },
    disableUntil: (id: string, ms: number, reason: string) => {
      disableCalls.push({ id, ms, reason });
      if (ms > 0) coolingNow.add(id); else disabledNow.add(id);
    },
    clearCooldown: (id: string) => { coolingNow.delete(id); },
    pushLog: (_e: ActivityEvent) => { /* noop */ },
  };
  return Object.assign(fake as any, { coolingNow, disabledNow, used, disableCalls, get index() { return index; }, set index(v) { index = v; } }) as any;
}

function k(id: string): VyceKey {
  return { id, apiKey: "sk-" + id, enabled: true, priority: 1, addedAt: 0 };
}

function baseConfig(): VyceProxyConfig {
  // deep-ish clone of DEFAULT_CONFIG
  return {
    server: { ...DEFAULT_CONFIG.server },
    upstream: { ...DEFAULT_CONFIG.upstream },
    rotation: { ...DEFAULT_CONFIG.rotation },
    keys: [],
  };
}

// Build a queued callUpstream mock: an array of pre-canned responses OR throwers.
type QueuedItem =
  | { kind: "res"; status: number; text?: string; headers?: Record<string, string>; streamBody?: ReadableStream<Uint8Array> }
  | { kind: "throw"; error: Error };
function makeCallUpstream(queue: QueuedItem[]) {
  let i = 0;
  return async (_opts: UpstreamCallOptions): Promise<VyceUpstreamResponse> => {
    const item = queue[i++];
    if (!item) throw new Error("makeCallUpstream: queue exhausted");
    if (item.kind === "throw") throw item.error;
    const headers = new Headers(item.headers);
    const isSse = (item.headers?.["content-type"] ?? "").includes("text/event-stream");
    return {
      status: item.status,
      headers,
      body: isSse ? (item.streamBody ?? null) : null,
      json: null,
      text: isSse ? null : (item.text ?? ""),
      latencyMs: 10,
    };
  };
}

function deps(keys: VyceKey[], state: any, callUpstream: any, config = baseConfig()): FailoverDeps {
  return {
    keys: () => keys,
    state,
    callUpstream,
    config,
    log: () => {},
  };
}

function args(): ForwardArgs {
  return { path: "/chat/completions", method: "POST", body: JSON.stringify({ model: "auto", stream: false }), headers: {} };
}

// ---- tests ----

describe("failover: 429 then 200", () => {
  it("returns the 200 body, finalKeyId = second key, first key cooling with defaultCooldownMs, index advanced", async () => {
    const keys = [k("a"), k("b")];
    const state = makeFakeState({ initialIndex: 0 });
    const callUpstream = makeCallUpstream([
      { kind: "res", status: 429, text: "rate limit" },
      { kind: "res", status: 200, text: JSON.stringify({ ok: true }), headers: { "content-type": "application/json" } },
    ]);
    const result = await forwardWithFailover(deps(keys, state, callUpstream), args());
    expect(result.status).toBe(200);
    expect(result.body.toString("utf8")).toContain('"ok":true');
    expect(result.attempts.length).toBe(2);
    expect(result.finalKeyId).toBe("b");
    expect(state.used.has("a")).toBe(false); // a failed, not recorded
    expect(state.used.get("b")).toBe(1); // b succeeded once
    expect(state.disableCalls.length).toBe(1);
    expect(state.disableCalls[0].id).toBe("a");
    expect(state.disableCalls[0].ms).toBe(DEFAULT_CONFIG.rotation.defaultCooldownMs);
    // currentIndex advanced to the second key (index 1)
    expect(state.getCurrentIndex()).toBe(1);
  });
});

describe("failover: all keys cooling", () => {
  it("returns 503 with body containing 'All keys exhausted' and no upstream call made", async () => {
    const keys = [k("a"), k("b")];
    // Both keys cooling at start; the loop should break WITHOUT calling the upstream.
    let calls = 0;
    const callUpstream = async (_o: UpstreamCallOptions) => { calls++; return {} as VyceUpstreamResponse; };
    const state = makeFakeState({ initialIndex: 0, cooling: new Set(["a", "b"]) });
    const result = await forwardWithFailover(deps(keys, state, callUpstream as any), args());
    expect(calls).toBe(0);
    expect(result.status).toBe(503);
    expect(result.body.toString("utf8")).toContain("All keys exhausted");
    expect(result.finalKeyId).toBeNull();
    expect(result.attempts.length).toBe(0);
  });
});

describe("failover: fatal 400 non-quota", () => {
  it("returns the 400 to the client immediately without advancing rotation or setting cooldown", async () => {
    const keys = [k("a"), k("b")];
    const state = makeFakeState({ initialIndex: 0 });
    const callUpstream = makeCallUpstream([
      { kind: "res", status: 400, text: JSON.stringify({ error: { message: "bad request" } }), headers: { "content-type": "application/json" } },
    ]);
    const result = await forwardWithFailover(deps(keys, state, callUpstream), args());
    expect(result.status).toBe(400);
    expect(result.body.toString("utf8")).toContain("bad request");
    expect(result.attempts.length).toBe(1);
    expect(result.attempts[0].reason).toBe("fatal_400");
    expect(result.attempts[0].cooldownAppliedMs).toBe(0);
    expect(state.disableCalls.length).toBe(0);
    expect(state.getCurrentIndex()).toBe(0); // NOT advanced
    expect(state.used.has("a")).toBe(false); // 400 does not count as success-atomic
  });
});

describe("failover: 401 sets weekly cooldown", () => {
  it("applies weeklyCooldownMs onto the key that 401'd and rotates to next", async () => {
    const keys = [k("a"), k("b")];
    const state = makeFakeState({ initialIndex: 0 });
    const callUpstream = makeCallUpstream([
      { kind: "res", status: 401, text: "unauthorized" },
      { kind: "res", status: 200, text: JSON.stringify({ ok: true }), headers: { "content-type": "application/json" } },
    ]);
    const result = await forwardWithFailover(deps(keys, state, callUpstream), args());
    expect(result.status).toBe(200);
    expect(state.disableCalls.length).toBe(1);
    expect(state.disableCalls[0].id).toBe("a");
    // classifySwitch(401) -> weeklyCooldownMs (7d). The exact value comes from DEFAULT_CONFIG.
    expect(state.disableCalls[0].ms).toBe(DEFAULT_CONFIG.rotation.weeklyCooldownMs);
    expect(state.disableCalls[0].reason).toBe("status_401");
  });
});

describe("failover: effective rotation settings", () => {
  it("uses the configured cooldown for HTTP status rotation instead of DEFAULT_CONFIG", async () => {
    const keys = [k("a"), k("b")];
    const state = makeFakeState({ initialIndex: 0 });
    const config = baseConfig();
    config.rotation.defaultCooldownMs = 321;
    config.rotation.weeklyCooldownMs = 654;
    const callUpstream = makeCallUpstream([
      { kind: "res", status: 429, text: "rate limit" },
      { kind: "res", status: 200, text: JSON.stringify({ ok: true }), headers: { "content-type": "application/json" } },
    ]);

    await forwardWithFailover(deps(keys, state, callUpstream, config), args());
    expect(state.disableCalls[0].ms).toBe(321);
  });
});

describe("failover: streaming", () => {
  it("returns stream=true with upstreamStream handed back, no buffering", async () => {
    const state = makeFakeState({ initialIndex: 0 });
    const keys = [k("a")];
    const sseImage = "data: {\"id\":\"x\"}\n\n";
    const streamBytes = new TextEncoder().encode(sseImage);
    const upstreamStream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(streamBytes); controller.close(); },
    });
    const callUpstream = makeCallUpstream([
      { kind: "res", status: 200, headers: { "content-type": "text/event-stream" }, streamBody: upstreamStream },
    ]);
    const streamArgs: ForwardArgs = {
      path: "/chat/completions",
      method: "POST",
      body: JSON.stringify({ model: "auto", stream: true }),
      headers: {},
    };
    const result = await forwardWithFailover(deps(keys, state, callUpstream), streamArgs);
    expect(result.status).toBe(200);
    expect(result.stream).toBe(true);
    expect(result.upstreamStream).not.toBeNull();
    expect(result.body.length).toBe(0); // not buffered
    // Drain the stream to confirm it carries the SSE bytes.
    const reader = result.upstreamStream!.getReader();
    let collected = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      collected += new TextDecoder().decode(value);
    }
    expect(collected).toBe(sseImage);
    expect(result.finalKeyId).toBe("a");
  });
});

describe("failover: model_disabled 503 is fatal (no cooldown, no rotation)", () => {
  it("returns the 503 immediately, no cooldown on the key", async () => {
    const keys = [k("a"), k("b")];
    const state = makeFakeState({ initialIndex: 0 });
    const callUpstream = makeCallUpstream([
      {
        kind: "res",
        status: 503,
        text: JSON.stringify({ error: { message: "model_disabled" } }),
        headers: { "content-type": "application/json" },
      },
    ]);
    const result = await forwardWithFailover(deps(keys, state, callUpstream), args());
    expect(result.status).toBe(503);
    expect(result.body.toString("utf8")).toContain("model_disabled");
    // Fatal => NO cooldown on the key, NO rotation advance.
    expect(state.disableCalls.length).toBe(0);
    expect(state.getCurrentIndex()).toBe(0);
    expect(result.attempts.length).toBe(1);
    expect(result.attempts[0].reason).toBe("model_disabled");
    expect(result.attempts[0].cooldownAppliedMs).toBe(0);
  });
});

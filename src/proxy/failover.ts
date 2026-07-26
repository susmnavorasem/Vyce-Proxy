// src/proxy/failover.ts вЂ” forwardWithFailover: the core rotation+failover loop.
// Adapted from the shared rotating-gateway engine lines 395-460
// (forwardWithFailoverUnlocked), ported to typed TS and our RotationState/keys API.
//
// Contract:
//  - Iterate up to config.rotation.maxFailoverAttempts OR until all keys are
//    exhausted (cooling/disabled), whichever comes first.
//  - Never spill to the client on the first soft error вЂ” keep rotating.
//  - Fatal errors (4xx non-quota, model_disabled) ARE returned to the client
//    immediately without consuming another key.
//  - Streaming responses pipe through to the client untouched.

import type { VyceKey, VyceProxyConfig } from "../config.ts";
import type { RotationState, ActivityEvent } from "../store/state.ts";
import { pickNextEnabled, moveToNextIndex } from "./rotation.ts";
import { classifySwitch } from "./errors.ts";
import type { UpstreamCallOptions, VyceUpstreamResponse } from "./upstream.ts";

export interface AttemptLog {
  keyId: string;
  keyIndex: number;
  status: number;
  reason: string;
  latencyMs: number;
  cooldownAppliedMs: number;
  at: number;
}

export interface ForwardResult {
  /** Final HTTP status returned to the client. */
  status: number;
  /** Final body returned to the client (string for JSON; empty for streaming). */
  body: Buffer;
  /** Response headers to forward to the client. */
  headers: Record<string, string>;
  /** Per-key attempts for the admin log. */
  attempts: AttemptLog[];
  /** Which key succeeded, or null if all failed. */
  finalKeyId: string | null;
  /** True iff the upstream returned an SSE stream. */
  stream: boolean;
  /** When stream=true, hand this to the caller to pipe through. */
  upstreamStream: ReadableStream<Uint8Array> | null;
}

export interface FailoverDeps {
  keys: () => VyceKey[];
  state: RotationState;
  /** Injected upstream caller so tests can mock without touching network. */
  callUpstream: (opts: UpstreamCallOptions) => Promise<VyceUpstreamResponse>;
  config: VyceProxyConfig;
  /** Push an activity event into the state ring buffer (state.pushLog). */
  log: (e: ActivityEvent) => void;
}

export interface ForwardArgs {
  path: string;
  method?: string;
  body?: string | Buffer | null;
  headers?: Record<string, string>;
  model?: string;
  /** Abort when the downstream HTTP client disconnects. */
  signal?: AbortSignal;
}

/**
 * Forward a single client request to the Vyce upstream, rotating keys on soft
 * failures until either one succeeds, one hits a fatal error, or all keys are
 * exhausted. NEVER spills the first soft error to the client.
 */
export async function forwardWithFailover(
  deps: FailoverDeps,
  args: ForwardArgs,
): Promise<ForwardResult> {
  const { keys, state, callUpstream, config, log } = deps;
  const attempts: AttemptLog[] = [];

  // Build outgoing headers: strip the incoming client Authorization (vyce upstream
  // uses its own rotated bearer). We never forward it.
  const outgoingHeaders: Record<string, string> = {};
  if (args.headers) {
    for (const [k, v] of Object.entries(args.headers)) {
      if (v === undefined) continue;
      const lk = k.toLowerCase();
      if (lk === "authorization") continue; // vyce auth comes from the rotated key
      if (lk === "host") continue; // Node sets its own Host on upstream fetch
      if (lk === "content-length") continue; // we pass body as-is; fetch rewrites length
      if (lk === "connection" || lk === "keep-alive" || lk === "proxy-connection") continue;
      outgoingHeaders[k] = v;
    }
  }

  // Detect streaming requests from the JSON body and set Accept for SSE.
  const streamRequested = bodyIsStreamRequested(args.body);
  if (streamRequested) {
    outgoingHeaders["Accept"] = "text/event-stream";
  }

  const maxAttempts = Math.max(1, Math.min(config.rotation.maxFailoverAttempts, Math.max(1, keys().length)));

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const picked = pickNextEnabled(state, keys());
    if (!picked) {
      // No key available вЂ” the loop is exhausted; let the post-loop 503 handle it.
      log({
        at: Date.now(),
        kind: "info",
        model: args.model,
        message: "failover: no enabled non-cooling key available",
      });
      break;
    }

    const { key, index } = picked;
    const opts: UpstreamCallOptions = {
      baseUrl: config.upstream.baseUrl,
      apiKey: key.apiKey,
      path: args.path,
      method: args.method ?? "POST",
      body: args.body ?? null,
      headers: outgoingHeaders,
      timeoutMs: config.upstream.timeoutMs,
      signal: args.signal,
    };

    let upstreamRes: VyceUpstreamResponse;
    try {
      upstreamRes = await callUpstream(opts);
    } catch (err) {
      if (args.signal?.aborted) {
        throw err;
      }
      // Network/timeout/abort: treat as soft failure, apply the default cooldown,
      // rotate, and KEEP GOING (do not spill on first error).
      const cooldownMs = config.rotation.defaultCooldownMs;
      attempts.push({
        keyId: key.id,
        keyIndex: index,
        status: 0,
        reason: "network_error",
        latencyMs: 0,
        cooldownAppliedMs: cooldownMs,
        at: Date.now(),
      });
      log({
        at: Date.now(),
        kind: "switch",
        model: args.model,
        keyId: key.id,
        status: 0,
        reason: "network_error",
        message: `failover: network_error key=${key.id} err=${(err as Error)?.message ?? String(err)}`,
      });
      state.disableUntil(key.id, cooldownMs, "network_error");
      moveToNextIndex(state, keys());
      continue;
    }

    const bodyText = upstreamRes.text ?? "";
    const decision = classifySwitch(upstreamRes.status, bodyText, upstreamRes.headers, config.rotation);

    if (decision.fatal) {
      // Fatal: return immediately to the client without further rotation.
      attempts.push({
        keyId: key.id,
        keyIndex: index,
        status: upstreamRes.status,
        reason: decision.reason,
        latencyMs: upstreamRes.latencyMs,
        cooldownAppliedMs: 0,
        at: Date.now(),
      });
      if (upstreamRes.status === 200) {
        state.recordUse(key.id, upstreamRes.latencyMs);
      }
      log({
        at: Date.now(),
        kind: "info",
        model: args.model,
        keyId: key.id,
        status: upstreamRes.status,
        reason: decision.reason,
        message: `failover: fatal ${decision.reason} key=${key.id} -> return to client`,
      });
      return finalizeFromUpstream(upstreamRes, key.id, attempts, args);
    }

    if (!decision.shouldSwitch) {
      // Success.
      state.recordUse(key.id, upstreamRes.latencyMs);
      attempts.push({
        keyId: key.id,
        keyIndex: index,
        status: upstreamRes.status,
        reason: decision.reason,
        latencyMs: upstreamRes.latencyMs,
        cooldownAppliedMs: 0,
        at: Date.now(),
      });
      log({
        at: Date.now(),
        kind: "success",
        model: args.model,
        keyId: key.id,
        status: upstreamRes.status,
        reason: decision.reason,
        message: `failover: success key=${key.id} status=${upstreamRes.status} latency=${Math.round(upstreamRes.latencyMs)}ms`,
        latencyMs: upstreamRes.latencyMs,
      });
      return finalizeFromUpstream(upstreamRes, key.id, attempts, args);
    }

    // Soft failure: record the attempt, apply cooldown, rotate, continue.
    attempts.push({
      keyId: key.id,
      keyIndex: index,
      status: upstreamRes.status,
      reason: decision.reason,
      latencyMs: upstreamRes.latencyMs,
      cooldownAppliedMs: decision.cooldownMs,
      at: Date.now(),
    });
    log({
      at: Date.now(),
      kind: "switch",
      model: args.model,
      keyId: key.id,
      status: upstreamRes.status,
      reason: decision.reason,
      message: `failover: switch key=${key.id} reason=${decision.reason} cooldown=${decision.cooldownMs}ms`,
    });
    state.disableUntil(key.id, decision.cooldownMs, decision.reason, {
      status: upstreamRes.status,
      body: bodyText,
    });
    moveToNextIndex(state, keys());
    // Continue to next attempt вЂ” do NOT spill the soft error to the client yet.
  }

  // All keys exhausted / loop ran out: return a 503 to the client.
  const exhaustedBody = JSON.stringify({
    error: {
      message: "All keys exhausted or cooling",
      type: "server_error",
      attempts,
    },
  });
  log({
    at: Date.now(),
    kind: "error",
    model: args.model,
    message: `failover: ALL keys exhausted (attempts=${attempts.length})`,
  });
  return {
    status: 503,
    body: Buffer.from(exhaustedBody, "utf8"),
    headers: { "content-type": "application/json" },
    attempts,
    finalKeyId: null,
    stream: false,
    upstreamStream: null,
  };
}

/** Build a ForwardResult from a successful/fatal upstream response (NOT a soft failure). */
function finalizeFromUpstream(
  upstream: VyceUpstreamResponse,
  keyId: string,
  attempts: AttemptLog[],
  args: ForwardArgs,
): ForwardResult {
  const contentType = upstream.headers.get("content-type") ?? "application/json";
  const forwardHeaders: Record<string, string> = { "content-type": contentType };
  // Carry through a small allowlist of useful headers. Skip hop-by-hop/content-length.
  for (const h of ["x-request-id", "openai-organization", "openai-processing-ms"]) {
    const v = upstream.headers.get(h);
    if (v !== null) forwardHeaders[h] = v;
  }

  if (upstream.body !== null) {
    // Streaming SSE: hand the stream back; do NOT buffer.
    return {
      status: upstream.status,
      body: Buffer.alloc(0),
      headers: forwardHeaders,
      attempts,
      finalKeyId: keyId,
      stream: true,
      upstreamStream: upstream.body,
    };
  }

  const text = upstream.text ?? "";
  return {
    status: upstream.status,
    body: Buffer.from(text, "utf8"),
    headers: forwardHeaders,
    attempts,
    finalKeyId: keyId,
    stream: false,
    upstreamStream: null,
  };
}

/** Best-effort: detect {stream:true} in a JSON request body without mutating the body. */
function bodyIsStreamRequested(body?: string | Buffer | null): boolean {
  if (body === undefined || body === null) return false;
  let str: string;
  if (typeof body === "string") {
    str = body;
  } else if (Buffer.isBuffer(body)) {
    str = body.toString("utf8");
  } else {
    return false;
  }
  if (!str || str.length === 0) return false;
  // Lightweight substring check avoids a full JSON.parse just to read one flag.
  const trimmed = str.trimStart();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object") {
      return parsed.stream === true;
    }
  } catch {
    // Not valid JSON вЂ” default to non-streaming.
  }
  return false;
}

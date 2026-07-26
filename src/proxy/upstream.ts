// src/proxy/upstream.ts — thin fetch wrapper for the Vyce upstream.
// Does NOT classify statuses; the caller (failover.ts) does that.
// Streaming-aware: SSE responses are returned as a live ReadableStream; JSON/text
// responses are eagerly buffered and parsed.

export interface VyceUpstreamResponse {
  status: number;
  headers: Headers;
  /** Live stream for SSE responses; null after JSON/text bodies are buffered. */
  body: ReadableStream<Uint8Array> | null;
  /** Parsed JSON body if content-type is JSON and parsing succeeded, else null. */
  json: unknown | null;
  /** Raw text body for non-streaming responses; null for SSE. */
  text: string | null;
  latencyMs: number;
}

export interface UpstreamCallOptions {
  baseUrl: string;
  apiKey: string;
  /** Path beginning with "/", e.g. "/chat/completions". */
  path: string;
  method?: string;
  body?: string | Buffer | null;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** Caller-supplied abort signal (e.g. for client disconnect). */
  signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Call the Vyce upstream. Sets Authorization + Content-Type with the rotated key's
 * bearer; the caller-supplied headers may override these. The incoming CLIENT
 * Authorization MUST be stripped by the caller (failover.ts/server.ts) — this module
 * never re-adds a client bearer.
 */
export async function callVyceUpstream(opts: UpstreamCallOptions): Promise<VyceUpstreamResponse> {
  const method = opts.method ?? "POST";
  const url = buildUrl(opts.baseUrl, opts.path);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const abortFromCaller = () => controller.abort();
  if (opts.signal?.aborted) controller.abort();
  else opts.signal?.addEventListener("abort", abortFromCaller, { once: true });
  const signal = controller.signal;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  let streaming = false;

  const headers = new Headers({
    Authorization: `Bearer ${opts.apiKey}`,
    "Content-Type": "application/json",
  });
  if (opts.headers) {
    for (const [k, v] of Object.entries(opts.headers)) {
      if (v === undefined) continue;
      headers.set(k, v);
    }
  }

  try {
    const start = performance.now();
    const response = await fetch(url, {
      method,
      headers,
      body: (opts.body as BodyInit | null) ?? null,
      signal,
    });
    const latencyMs = performance.now() - start;

    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream")) {
      // This timeout covers connection/setup only. Once SSE headers arrive, the
      // caller owns the body lifetime and a healthy stream must remain open.
      clearTimeout(timeout);
      streaming = true;
      return {
        status: response.status,
        headers: response.headers,
        body: response.body,
        json: null,
        text: null,
        latencyMs,
      };
    }

    const text = await response.text();
    let json: unknown | null = null;
    if (contentType.includes("application/json")) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return {
      status: response.status,
      headers: response.headers,
      body: null,
      json,
      text,
      latencyMs,
    };
  } finally {
    clearTimeout(timeout);
    if (opts.signal && !streaming) {
      opts.signal.removeEventListener("abort", abortFromCaller);
    }
  }
}

function buildUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  const suffix = path.startsWith("/") ? path : "/" + path;
  return `${base}${suffix}`;
}

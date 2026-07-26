// src/config.ts — Vyce proxy: types, constants, pure helpers (no IO).

export interface VyceKey {
  id: string;        // short human label, e.g. "primary", "free-tier-1"
  apiKey: string;    // "sk-..."
  enabled: boolean;  // user-toggleable
  priority: number;  // lower = picked first within tie-break rounds
  addedAt: number;   // unix ms timestamp
  notes?: string;
}

export interface VyceProxyConfig {
  server: { port: number; host: string };
  upstream: { baseUrl: string; timeoutMs: number };
  rotation: {
    maxFailoverAttempts: number;
    defaultCooldownMs: number;
    weeklyCooldownMs: number;
    emptyContentCooldownMs: number;
  };
  keys: VyceKey[];
}

export interface KeyRuntimeState {
  id: string;
  current: boolean;
  requestsServed: number;
  lastUsedAt: number | null;
  cooldownUntil: number;        // 0 when not cooling
  cooldownReason: string | null;
  lastError: { status: number; body: string; at: number } | null;
  quotaExhausted: boolean;
  failed: boolean;
}

export const UPSTREAM_MODELS = [
  "auto",
  "claude-sonnet-5",
  "claude-sonnet-4-6",
  "claude-haiku-4-5",
  "claude-fable-5",      // currently upstream-disabled
  "minimax-m3",
  "deepseek-v4-flash",
  "glm-5.2",
  "gemini-3.1-flash-lite",
  "gemini-3.6-flash",
  "gpt-5.6-sol",         // currently upstream-disabled
  "nemotron-ultra-550b",
  "nemotron-vision",
  "mimo-v2.5-pro",
];

export const DEFAULT_DISABLED_MODELS = new Set<string>(["claude-fable-5", "gpt-5.6-sol"]);

export const DEFAULT_CONFIG: VyceProxyConfig = {
  server: { port: 12004, host: "127.0.0.1" },
  upstream: {
    baseUrl: "https://vyceai.com/v1",
    timeoutMs: 30000,
  },
  rotation: {
    maxFailoverAttempts: 3,
    defaultCooldownMs: 60_000,
    weeklyCooldownMs: 7 * 24 * 60 * 60 * 1000,
    emptyContentCooldownMs: 30_000,
  },
  keys: [],
};

// HTTP statuses that should trigger a switch to the next key.
export const SWITCH_STATUSES = new Set<number>([401, 402, 403, 408, 429, 500, 502, 503, 504]);

// Substrings (lowercased body/reason) that mark an error as quota/usage exhaustion
// rather than a transient rate-limit. A quota-exhausted key is parked longer.
export const QUOTA_REASON_MARKERS = [
  "rate limit",
  "usage limit",
  "quota exceeded",
  "insufficient credits",
  "weekly usage limit",
  "model_disabled",
] as const;

// Substrings that mark a transient rate-limit (retryable after cooldown).
export const RATE_LIMIT_REASON_MARKERS = [
  "rate limit",
  "rate-limit",
  "too many requests",
  "concurrency",
] as const;

export function normalizeKey(partial: Partial<VyceKey>): VyceKey {
  const id = partial.id;
  const apiKey = partial.apiKey;
  if (!id || typeof id !== "string") {
    throw new Error("normalizeKey: id is required and must be a non-empty string");
  }
  if (!apiKey || typeof apiKey !== "string") {
    throw new Error("normalizeKey: apiKey is required and must be a non-empty string");
  }
  return {
    id,
    apiKey,
    enabled: partial.enabled ?? true,
    priority: partial.priority ?? Number.MAX_SAFE_INTEGER,
    addedAt: partial.addedAt ?? Date.now(),
    notes: partial.notes,
  };
}

export function maskKey(key: string): string {
  if (typeof key !== "string" || key.length === 0) return "";
  const tail = key.slice(-4);
  return key.startsWith("sk-") ? `sk-…${tail}` : `…${tail}`;
}

export function resolveConfig(overrides?: Partial<VyceProxyConfig>): VyceProxyConfig {
  if (!overrides) return deepCloneConfig(DEFAULT_CONFIG);
  const base = DEFAULT_CONFIG;
  return {
    server: {
      port: overrides.server?.port ?? base.server.port,
      host: overrides.server?.host ?? base.server.host,
    },
    upstream: {
      baseUrl: overrides.upstream?.baseUrl ?? base.upstream.baseUrl,
      timeoutMs: overrides.upstream?.timeoutMs ?? base.upstream.timeoutMs,
    },
    rotation: {
      maxFailoverAttempts: overrides.rotation?.maxFailoverAttempts ?? base.rotation.maxFailoverAttempts,
      defaultCooldownMs: overrides.rotation?.defaultCooldownMs ?? base.rotation.defaultCooldownMs,
      weeklyCooldownMs: overrides.rotation?.weeklyCooldownMs ?? base.rotation.weeklyCooldownMs,
      emptyContentCooldownMs: overrides.rotation?.emptyContentCooldownMs ?? base.rotation.emptyContentCooldownMs,
    },
    // keys replaced wholesale (not merged element-wise).
    keys: overrides.keys ?? [],
  };
}

export const isModelDisabled = (m: string): boolean => DEFAULT_DISABLED_MODELS.has(m);

// --- internal helpers (not exported via the spec, but kept local & pure) ---

function deepCloneConfig(cfg: VyceProxyConfig): VyceProxyConfig {
  return {
    server: { ...cfg.server },
    upstream: { ...cfg.upstream },
    rotation: { ...cfg.rotation },
    keys: [],
  };
}

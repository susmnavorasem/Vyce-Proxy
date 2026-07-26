// src/store/state.ts — In-memory runtime rotation state. NOT persisted (resets on restart).

import type { VyceKey, KeyRuntimeState } from "../config.ts";

export interface ActivityEvent {
  at: number;           // unix ms
  kind: "rotate" | "switch" | "success" | "error" | "info";
  model?: string;
  keyId?: string;
  status?: number;     // http status if relevant
  reason?: string;     // e.g. "status_429"
  message: string;     // human-ready summary
  latencyMs?: number;
}

export interface StateSnapshot {
  currentIndex: number;
  paused: boolean;
  totalRequestsServed: number;
  lastUpstreamLatencyMs: number | null;
  keys: Array<{ key: VyceKey; state: KeyRuntimeState }>;
  recent: ActivityEvent[];
}

const RING_BUFFER_CAP = 200;

export class RotationState {
  private keysProvider: () => VyceKey[];
  private keyStates = new Map<string, KeyRuntimeState>();
  private logs: ActivityEvent[] = [];
  private currentIndex = 0;
  private paused = false;
  private totalRequestsServed = 0;
  private lastUpstreamLatencyMs: number | null = null;
  private listeners = new Set<(snapshot: StateSnapshot) => void>();

  constructor(keysProvider: () => VyceKey[]) {
    this.keysProvider = keysProvider;
  }

  /** Current state + key list merged with runtime states. */
  get snapshot(): StateSnapshot {
    const keys = this.keysProvider();
    const merged = keys.map((key, index) => ({
      key,
      state: this.ensureState(key.id, index),
    }));
    return {
      currentIndex: this.currentIndex,
      paused: this.paused,
      totalRequestsServed: this.totalRequestsServed,
      lastUpstreamLatencyMs: this.lastUpstreamLatencyMs,
      keys: merged,
      recent: this.logs.slice(0, 50),
    };
  }

  /** Return key at currentIndex if it exists, is enabled and not cooling; else null. */
  currentKey(): VyceKey | null {
    const keys = this.keysProvider();
    if (keys.length === 0) return null;
    const idx = this.currentIndex;
    if (idx < 0 || idx >= keys.length) return null;
    const key = keys[idx];
    if (!key.enabled) return null;
    if (this.isCooling(key.id)) return null;
    return key;
  }

  getCurrentIndex(): number {
    return this.currentIndex;
  }

  /** Clamp to 0..len-1; update current flags; emit. */
  setCurrentIndex(i: number): void {
    const keys = this.keysProvider();
    if (keys.length === 0) {
      this.currentIndex = 0;
      this.emit();
      return;
    }
    const clamped = Math.max(0, Math.min(i, keys.length - 1));
    if (clamped !== this.currentIndex) {
      this.updateCurrentFlag(this.currentIndex, false);
      this.currentIndex = clamped;
      this.updateCurrentFlag(this.currentIndex, true);
    }
    this.emit();
  }

  /** Record a successful use of the key with given latency. */
  recordUse(id: string, latencyMs: number): void {
    const st = this.ensureState(id);
    st.requestsServed += 1;
    st.lastUsedAt = Date.now();
    this.lastUpstreamLatencyMs = latencyMs;
    this.totalRequestsServed += 1;
    this.emit();
  }

  /** Put the key into cooldown until now+cooldownMs with an optional lastError. */
  disableUntil(id: string, cooldownMs: number, reason: string, lastError?: { status: number; body: string }): void {
    const st = this.ensureState(id);
    st.cooldownUntil = Date.now() + cooldownMs;
    st.cooldownReason = reason;
    if (lastError) {
      st.lastError = { status: lastError.status, body: lastError.body, at: Date.now() };
    }
    this.emit();
  }

  /** Clear cooldown for a key. */
  clearCooldown(id: string): void {
    const st = this.ensureState(id);
    st.cooldownUntil = 0;
    st.cooldownReason = null;
    this.emit();
  }

  markQuotaExhausted(id: string): void {
    const st = this.ensureState(id);
    st.quotaExhausted = true;
    this.emit();
  }

  markFailed(id: string): void {
    const st = this.ensureState(id);
    st.failed = true;
    this.emit();
  }

  isCooling(id: string): boolean {
    const st = this.ensureState(id);
    return st.cooldownUntil > Date.now();
  }

  /** Advance to the next index (circular). Returns -1 if no keys. */
  moveToNextIndex(): number {
    const keys = this.keysProvider();
    if (keys.length === 0) return -1;
    const next = (this.currentIndex + 1) % keys.length;
    this.setCurrentIndex(next);
    return next;
  }

  /** Push an activity event into the ring buffer (cap 200, drop tail). */
  pushLog(event: ActivityEvent): void {
    this.logs.unshift(event);
    if (this.logs.length > RING_BUFFER_CAP) {
      this.logs.length = RING_BUFFER_CAP;
    }
    this.emit();
  }

  recentLogs(limit = 50): ActivityEvent[] {
    return this.logs.slice(0, limit);
  }

  /** Subscribe to snapshot updates. Returns an unsubscribe function. */
  subscribe(fn: (s: StateSnapshot) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  emit(): void {
    const snap = this.snapshot;
    for (const fn of this.listeners) {
      try {
        fn(snap);
      } catch {
        // Listeners must never break the state machine.
      }
    }
  }

  pause(): void {
    this.paused = true;
    this.emit();
  }

  resume(): void {
    this.paused = false;
    this.emit();
  }

  isPaused(): boolean {
    return this.paused;
  }

  // ----- private -----

  /** Ensure a default KeyRuntimeState exists for the id; if atIndex is provided and matches
   *  the current currentIndex, mark state.current=true. */
  private ensureState(id: string, atIndex?: number): KeyRuntimeState {
    let st = this.keyStates.get(id);
    if (!st) {
      st = {
        id,
        current: false,
        requestsServed: 0,
        lastUsedAt: null,
        cooldownUntil: 0,
        cooldownReason: null,
        lastError: null,
        quotaExhausted: false,
        failed: false,
      };
      this.keyStates.set(id, st);
    }
    if (atIndex !== undefined && atIndex === this.currentIndex) {
      st.current = true;
    }
    return st;
  }

  private updateCurrentFlag(index: number, value: boolean): void {
    const keys = this.keysProvider();
    if (index < 0 || index >= keys.length) return;
    const id = keys[index].id;
    const st = this.ensureState(id);
    st.current = value;
  }
}

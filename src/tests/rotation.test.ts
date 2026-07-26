// src/tests/rotation.test.ts — covers the pure rotation primitives in
// src/proxy/rotation.ts (moveToNextIndex, pickCurrentIndex, pickNextEnabled).
// No network, no IO; uses a tiny fake RotationState.

import { describe, it, expect } from "vitest";
import { moveToNextIndex, pickCurrentIndex, pickNextEnabled } from "../proxy/rotation.ts";
import type { RotationState } from "../store/state.ts";
import type { VyceKey } from "../config.ts";

// Minimal stand-in for RotationState: in-memory currentIndex + cooling set.
function makeFakeState(opts: { currentIndex: number; cooling?: Set<string> } = { currentIndex: 0 }): RotationState {
  const cooling = opts.cooling ?? new Set<string>();
  // We construct a real RotationState but with a keys provider that returns [],
  // then we override the few methods we need via a Proxy. Simpler: hand-roll an
  // object typed as RotationState implementing only the methods rotation.ts calls.
  const fake: RotationState = {
    getCurrentIndex: () => opts.currentIndex,
    setCurrentIndex: (i: number) => {
      opts.currentIndex = i;
    },
    isCooling: (id: string) => cooling.has(id),
  } as unknown as RotationState;
  return fake;
}

function k(id: string, extra: Partial<VyceKey> = {}): VyceKey {
  return { id, apiKey: "sk-" + id, enabled: true, priority: 1, addedAt: 0, ...extra };
}

describe("rotation.moveToNextIndex", () => {
  it("advances +1 from a middle index", () => {
    const keys = [k("a"), k("b"), k("c")];
    const s = makeFakeState({ currentIndex: 1 });
    expect(moveToNextIndex(s, keys)).toBe(2);
    expect(s.getCurrentIndex()).toBe(2);
  });

  it("wraps around at end (last -> 0)", () => {
    const keys = [k("a"), k("b"), k("c")];
    const s = makeFakeState({ currentIndex: 2 });
    expect(moveToNextIndex(s, keys)).toBe(0);
    expect(s.getCurrentIndex()).toBe(0);
  });

  it("stays at 0 when length === 1", () => {
    const keys = [k("a")];
    const s = makeFakeState({ currentIndex: 0 });
    expect(moveToNextIndex(s, keys)).toBe(0);
    expect(s.getCurrentIndex()).toBe(0);
  });

  it("returns -1 when length === 0", () => {
    const s = makeFakeState({ currentIndex: 0 });
    expect(moveToNextIndex(s, [])).toBe(-1);
  });
});

describe("rotation.pickCurrentIndex", () => {
  it("returns current index when it is enabled and not cooling (no force-rotate)", () => {
    const keys = [k("a"), k("b"), k("c")];
    const s = makeFakeState({ currentIndex: 1 });
    expect(pickCurrentIndex(s, keys)).toBe(1);
    expect(s.getCurrentIndex()).toBe(1); // unchanged — does NOT rotate
  });

  it("skips disabled keys", () => {
    const keys = [k("a", { enabled: false }), k("b"), k("c")];
    const s = makeFakeState({ currentIndex: 0 });
    expect(pickCurrentIndex(s, keys)).toBe(1);
    expect(s.getCurrentIndex()).toBe(1); // moved to skipped one
  });

  it("skips cooling key and advances to the next enabled", () => {
    const keys = [k("a"), k("b"), k("c")];
    const s = makeFakeState({ currentIndex: 1, cooling: new Set(["b"]) });
    expect(pickCurrentIndex(s, keys)).toBe(2);
    expect(s.getCurrentIndex()).toBe(2);
  });

  it("returns -1 when ALL keys are cooling", () => {
    const keys = [k("a"), k("b"), k("c")];
    const s = makeFakeState({ currentIndex: 0, cooling: new Set(["a", "b", "c"]) });
    expect(pickCurrentIndex(s, keys)).toBe(-1);
  });

  it("returns -1 when no keys at all", () => {
    const s = makeFakeState({ currentIndex: 0 });
    expect(pickCurrentIndex(s, [])).toBe(-1);
  });
});

describe("rotation.pickNextEnabled", () => {
  it("returns {key, index} for the happy case", () => {
    const keys = [k("a"), k("b"), k("c")];
    const s = makeFakeState({ currentIndex: 0 });
    const picked = pickNextEnabled(s, keys);
    expect(picked).not.toBeNull();
    expect(picked!.key.id).toBe("a");
    expect(picked!.index).toBe(0);
  });

  it("returns null when all keys are disabled", () => {
    const keys = [k("a", { enabled: false }), k("b", { enabled: false })];
    const s = makeFakeState({ currentIndex: 0 });
    expect(pickNextEnabled(s, keys)).toBeNull();
  });
});
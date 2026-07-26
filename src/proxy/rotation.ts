// src/proxy/rotation.ts вЂ” Pure rotation primitives, adapted from RotatingGateway
// (the shared rotating-gateway engine lines 150-177).
// Adapted to use VyceKey.enabled + RotationState.isCooling instead of upstream-disabled flags.

import type { VyceKey } from "../config.ts";
import type { RotationState } from "../store/state.ts";

export type PickedKey = { key: VyceKey; index: number } | null;

/** Advance to the next index (circular). Returns -1 if there are no keys. */
export function moveToNextIndex(state: RotationState, keys: VyceKey[]): number {
  if (keys.length === 0) return -1;
  const next = (state.getCurrentIndex() + 1) % keys.length;
  state.setCurrentIndex(next);
  return next;
}

/** Find the next enabled, non-cooling key starting at the current index (circular search).
 *  Skips keys with enabled=false or state.isCooling(id)=true. Returns the chosen index or -1. */
export function pickCurrentIndex(state: RotationState, keys: VyceKey[]): number {
  if (keys.length === 0) return -1;
  const start = state.getCurrentIndex() % keys.length;
  let idx = start;
  do {
    const key = keys[idx];
    if (key.enabled && !state.isCooling(key.id)) {
      if (idx !== state.getCurrentIndex()) {
        state.setCurrentIndex(idx);
      }
      return idx;
    }
    idx = (idx + 1) % keys.length;
  } while (idx !== start);
  return -1;
}

/** Convenience: pick and return the {key, index} or null. */
export function pickNextEnabled(state: RotationState, keys: VyceKey[]): PickedKey {
  const idx = pickCurrentIndex(state, keys);
  if (idx === -1) return null;
  return { key: keys[idx], index: idx };
}

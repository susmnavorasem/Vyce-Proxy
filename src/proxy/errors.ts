// src/proxy/errors.ts — classifySwitch: maps upstream status + body text into a
// rotation decision. Pure function, no IO. Adapted from the upstream rotation
// patterns in the RotatingGateway project (the classifySwitch routine) and the
// failover-loop integration notes in the VyceAI batch spec.

import { DEFAULT_CONFIG, SWITCH_STATUSES, QUOTA_REASON_MARKERS, type VyceProxyConfig } from "../config.ts";

export interface SwitchDecision {
  /** Rotate to the next key after this response. */
  shouldSwitch: boolean;
  /** Cooldown to apply when shouldSwitch=true (ms). 0 means no cooldown. */
  cooldownMs: number;
  /** Short machine-readable reason slug, e.g. "status_429", "body_quota_exceeded", "fatal_400", "success". */
  reason: string;
  /** Fatal = return the response to the client immediately, do NOT rotate. */
  fatal: boolean;
}

// Body markers that downgrade a cooldown to weekly (7d) regardless of HTTP status.
// Matched as case-insensitive substring of the body text.
const AUTH_BODY_MARKERS = ["insufficient credits", "weekly usage limit", "authentication", "unauthorized"];
const MODEL_DISABLED_MARKER = "model_disabled";

function parseRetryAfterSeconds(headers?: Headers): number | null {
  if (!headers) return null;
  const raw = headers.get("retry-after");
  if (raw === null) return null;
  // HTTP spec allows either delta-seconds or HTTP-date. We only honor seconds here.
  const seconds = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return seconds;
}

/**
 * Decide whether to rotate to the next rotation key and what cooldown to apply.
 *
 * Rules (see spec FILE 1):
 *  - 200                       → no switch, success.
 *  - 429                       → switch; cooldown = Retry-After (max 60s) else default.
 *  - 401 / 403                 → switch; cooldown = weeklyCooldownMs (7d).
 *  - 400 / 404 / 422           → fatal (return to client, no rotation).
 *  - 5xx (>=500)               → switch; cooldown 15s, EXCEPT 503 with "model_disabled"
 *                                 in body → fatal (don't burn the key on a model problem).
 *  - body markers (QUOTA_REASON_MARKERS) when status ∈ SWITCH_STATUSES → switch;
 *                                 weekly cooldown for auth-keywords, default otherwise.
 *                                 Body cooldown wins if it's longer than the status cooldown.
 *  - anything else unclassified → conservative switch with default cooldown.
 */
export function classifySwitch(
  status: number,
  bodyText: string,
  headers?: Headers,
  rotation: VyceProxyConfig["rotation"] = DEFAULT_CONFIG.rotation,
): SwitchDecision {
  const text = (bodyText ?? "").toLowerCase();

  // 1. Success.
  if (status === 200) {
    return { shouldSwitch: false, cooldownMs: 0, reason: "success", fatal: false };
  }

  // 2. Explicit rate-limit: honor Retry-After (capped at 60s), else default cooldown.
  if (status === 429) {
    const ra = parseRetryAfterSeconds(headers);
    const cooldownMs =
      ra !== null ? Math.min(ra * 1000, 60_000) : rotation.defaultCooldownMs;
    return { shouldSwitch: true, cooldownMs, reason: "status_429", fatal: false };
  }

  // 3. Auth failure: park the key for a week.
  if (status === 401 || status === 403) {
    return {
      shouldSwitch: true,
      cooldownMs: rotation.weeklyCooldownMs,
      reason: `status_${status}`,
      fatal: false,
    };
  }

  // 4. Fatal client errors (model/request problem, not a key problem).
  if (status === 400 || status === 404 || status === 422) {
    return { shouldSwitch: false, cooldownMs: 0, reason: `fatal_${status}`, fatal: true };
  }

  // 5. Server errors: short cooldown and rotate — unless it's the special
  //    503 + "model_disabled" case, where the model is the problem, not the key.
  if (status >= 500) {
    if (status === 503 && text.includes(MODEL_DISABLED_MARKER)) {
      return { shouldSwitch: false, cooldownMs: 0, reason: "model_disabled", fatal: true };
    }
    return { shouldSwitch: true, cooldownMs: 15_000, reason: `status_${status}`, fatal: false };
  }

  // 6. Body-text overrides: if a quota/auth marker appears in the body AND the
  //    status is in SWITCH_STATUSES, prefer the body-derived cooldown when it's
  //    longer than what the status would give.
  if (SWITCH_STATUSES.has(status)) {
    const authHit = AUTH_BODY_MARKERS.find((m) => text.includes(m));
    if (authHit) {
      return {
        shouldSwitch: true,
        cooldownMs: rotation.weeklyCooldownMs,
        reason: `body_${slugify(authHit)}`,
        fatal: false,
      };
    }
    const quotaHit = QUOTA_REASON_MARKERS.find((m) => text.includes(m));
    if (quotaHit) {
      // Body-derived quota cooldown is the default.
      const bodyCooldown = rotation.defaultCooldownMs;
      // Compare against a status-derived cooldown if status is in SWITCH_STATUSES but
      // wasn't caught by an explicit branch above (e.g. 402/408/500/502/504).
      const statusCooldown = guessStatusCooldownMs(status, rotation);
      const cooldown = Math.max(bodyCooldown, statusCooldown);
      return { shouldSwitch: true, cooldownMs: cooldown, reason: `body_${slugify(quotaHit)}`, fatal: false };
    }
  }

  // 7. Conservative default: rotate with the default cooldown.
  return { shouldSwitch: true, cooldownMs: rotation.defaultCooldownMs, reason: `status_${status}`, fatal: false };
}

function guessStatusCooldownMs(status: number, rotation: VyceProxyConfig["rotation"]): number {
  if (status === 429) {
    return rotation.defaultCooldownMs;
  }
  if (status === 401 || status === 403) {
    return rotation.weeklyCooldownMs;
  }
  if (status >= 500) {
    return 15_000;
  }
  return rotation.defaultCooldownMs;
}

function slugify(marker: string): string {
  return marker
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

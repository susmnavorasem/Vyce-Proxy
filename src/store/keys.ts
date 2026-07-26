// src/store/keys.ts — Thread-safe (in-process) JSON persistence for the static keys list.
// Persists ONLY the static VyceKey[] list. Runtime rotation state is NOT persisted here.
//
// Note on ESM + sync IO: this module runs as ESM ("type": "module"). `require` is
// unavailable in ESM, so we use module.createRequire(import.meta.url) to obtain a
// synchronous fs handle. keep `load()`/`save()`/`add()`/`remove()`/`update()`
// synchronous per the spec, and atomic writes via .tmp + rename.

import { createRequire } from "node:module";
import path from "node:path";
import type { VyceKey } from "../config.ts";
import { normalizeKey } from "../config.ts";

const nodeRequire = createRequire(import.meta.url);
const fsSync = nodeRequire("node:fs") as typeof import("node:fs");

export class KeysStore {
  private readonly path: string;
  private readonly mutex: { current: Promise<void> };

  constructor(p: string = "keys.json") {
    // Resolve relative to cwd so behavior is predictable regardless of import location.
    this.path = path.resolve(process.cwd(), p);
    this.mutex = { current: Promise.resolve() };
  }

  /** Load the keys list from disk. Returns [] if file missing/empty. */
  load(): VyceKey[] {
    let raw: string;
    try {
      raw = fsSync.readFileSync(this.path, "utf8");
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return [];
      throw new Error(`KeysStore.load(${this.path}): read failed: ${(e as Error).message}`);
    }
    if (!raw || raw.trim() === "") return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      throw new Error(`KeysStore.load(${this.path}): invalid JSON: ${(e as Error).message}`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error(`KeysStore.load: expected an array in ${this.path}, got ${typeof parsed}`);
    }
    const keys: VyceKey[] = [];
    for (let i = 0; i < parsed.length; i++) {
      const item = parsed[i];
      if (!item || typeof item !== "object") {
        throw new Error(`KeysStore.load: entry at index ${i} is not an object`);
      }
      // normalizeKey throws descriptive errors for missing id/apiKey.
      keys.push(normalizeKey(item as Partial<VyceKey>));
    }
    return keys;
  }

  /** Atomic write: write to `${path}.tmp`, then rename to `${path}`. */
  save(keys: VyceKey[]): void {
    const dir = path.dirname(this.path);
    try {
      if (dir && !fsSync.existsSync(dir)) {
        fsSync.mkdirSync(dir, { recursive: true });
      }
    } catch (e) {
      throw new Error(`KeysStore.save(${this.path}): mkdir failed: ${(e as Error).message}`);
    }
    const tmp = `${this.path}.tmp`;
    const payload = JSON.stringify(keys, null, 2);
    try {
      fsSync.writeFileSync(tmp, payload, "utf8");
      fsSync.renameSync(tmp, this.path);
    } catch (e) {
      // Best-effort cleanup of the temp file on failure.
      try {
        if (fsSync.existsSync(tmp)) fsSync.unlinkSync(tmp);
      } catch {
        /* ignore cleanup failure */
      }
      throw new Error(`KeysStore.save(${this.path}): write/rename failed: ${(e as Error).message}`);
    }
    // Note: this method is synchronous and does not await any async chain; the in-process
    // serialization mutex is kept only to support a potential future async swarm without
    // changing the public API. The sync fs ops above are inherently serialized.
    this.mutex.current = this.mutex.current.catch(() => {}).then(() => undefined);
  }

  /** Add a key. Throws on duplicate id. Returns the updated list. */
  add(key: VyceKey): VyceKey[] {
    const keys = this.load();
    if (keys.some((k) => k.id === key.id)) {
      throw new Error(`Duplicate key id: ${key.id}`);
    }
    keys.push(key);
    this.save(keys);
    return keys;
  }

  /** Remove a key by id. Returns the updated list (idempotent: missing id => unchanged list). */
  remove(id: string): VyceKey[] {
    const keys = this.load().filter((k) => k.id !== id);
    this.save(keys);
    return keys;
  }

  /** Update a key by id with a patch. id and apiKey are NOT patchable. Throws if id not found. */
  update(id: string, patch: Partial<VyceKey>): VyceKey[] {
    const keys = this.load();
    let found = false;
    const updated = keys.map((k) => {
      if (k.id !== id) return k;
      found = true;
      const { id: _ignoredId, apiKey: _ignoredApiKey, ...safePatch } = patch;
      return { ...k, ...safePatch };
    });
    if (!found) {
      throw new Error(`KeysStore.update: id not found: ${id}`);
    }
    this.save(updated);
    return updated;
  }
}

// renderer/app.js — VyceAI renderer logic. Plain ES module (no TS types, no build step).
// Polls the in-process admin backend and renders the 3-panel UI. All listeners attached
// here (no inline handlers in HTML — required by strict CSP script-src 'self').

import {
  play,
  pause,
  refresh,
  plus,
  trash,
  key as keyIcon,
  check,
  cross,
  swap,
  rotate,
  dot,
  statusDot,
  logoBars,
} from "./icons.js";

// ---- module state ----
const backendUrl = window.vyceNative?.backendUrl ?? "http://127.0.0.1:12004";
let pollTimer = null;
let selectedKeyId = null;
let logsLimit = 50;
let cachedKeys = [];          // last /admin/keys response: Array<{ ...VyceKey, apiKey: masked, state: KeyRuntimeState }>
let cachedState = null;       // last /admin/state response (flat shape)
let cachedLogs = [];          // last /admin/logs response: ActivityEvent[]
let cooldownTickTimer = null; // 1Hz setInterval to update cooldown badges in place
const revealTimers = new Map(); // keyId -> timeout id for reveal-to-mask revert
const revealRaw = new Map();    // keyId -> currently-revealed raw apiKey (for re-render continuity)

// ---- DOM refs (filled in on DOMContentLoaded) ----
const el = {};
const $ = (id) => document.getElementById(id);

// ============================================================
// Helpers
// ============================================================

/** Escape user-controlled text for safe innerHTML insertion.
 *  Uses \\u escapes so the literal bytes survive any transit intact and the
 *  runtime string is the standard HTML-entity set. */
function escapeHtml(s) {
  if (s === null || s === undefined) return "";
  return String(s)
    .replace(/&/g, "\u0026amp;")
    .replace(/</g, "\u0026lt;")
    .replace(/>/g, "\u0026gt;")
    .replace(/"/g, "\u0026quot;")
    .replace(/'/g, "\u0026#39;");
}

/** Relative "Nm ago" / "just now" from a unix-ms timestamp. */
function relativeTime(ms) {
  if (!ms) return "—";
  const d = Date.now() - ms;
  if (d < 0) return "in the future";
  if (d < 5_000) return "just now";
  const s = Math.floor(d / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const days = Math.floor(h / 24);
  return `${days}d ago`;
}

/** Format a unix-ms timestamp as HH:MM:SS.mmm local. */
function formatTime(ms) {
  const dt = new Date(ms);
  const pad = (n, l = 2) => String(n).padStart(l, "0");
  return `${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}.${pad(dt.getMilliseconds(), 3)}`;
}

/** Map a key state to a status color token (for badges / row borders). */
function keyStateColor(state) {
  if (!state) return "var(--status-idle)";
  if (state.failed || state.lastError) return "var(--status-error)";
  if (state.cooldownUntil && state.cooldownUntil > Date.now()) return "var(--status-cooling)";
  if (state.quotaExhausted) return "var(--status-error)";
  if (state.current) return "var(--status-active)";
  return "var(--status-idle)";
}

/** Determine the overall pill color + label from cachedState. */
function overallStatus(state) {
  if (!state) return { color: "var(--status-idle)", label: "offline" };
  if (state.paused) return { color: "var(--status-muted)", label: "paused" };
  if (state.coolingCount > 0) return { color: "var(--status-cooling)", label: `cooling · ${state.coolingCount} ${state.coolingCount === 1 ? "key" : "keys"}` };
  if (state.enabledCount === 0) return { color: "var(--status-idle)", label: "idle" };
  if (state.keysCount === 0) return { color: "var(--status-idle)", label: "empty" };
  return { color: "var(--status-ok)", label: `running · ${state.enabledCount} active` };
}

/** Subtle visual flash on a list container to avoid flicker. */
function flash(node) {
  if (!node) return;
  node.style.opacity = "0.7";
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      node.style.transition = "opacity 180ms ease";
      node.style.opacity = "1";
    });
  });
}

// ============================================================
// Network
// ============================================================

async function fetchAdmin(path, options = {}) {
  const url = `${backendUrl}${path}`;
  const r = await fetch(url, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers ?? {}) },
  });
  if (!r.ok) {
    const text = await r.text().catch(() => "");
    throw new Error(`${r.status} ${r.statusText}: ${text}`);
  }
  const ct = r.headers.get("content-type") || "";
  if (!ct.includes("application/json")) return null;
  return r.json();
}

/** Single poll cycle: fetch the three admin endpoints in parallel. Partial failures
 *  keep last-good cached values; full failure shows the backend banner. */
async function poll() {
  const tasks = [
    fetchAdmin("/admin/state").then((s) => { cachedState = s; }),
    fetchAdmin("/admin/keys").then((j) => { cachedKeys = (j && j.keys) ? j.keys : []; }),
    fetchAdmin(`/admin/logs?limit=${logsLimit}`).then((j) => { cachedLogs = (j && j.logs) ? j.logs : []; }),
  ];
  const settled = await Promise.allSettled(tasks);
  const okCount = settled.filter((s) => s.status === "fulfilled").length;
  if (okCount === 0) {
    el.backendBanner.hidden = false;
  } else {
    el.backendBanner.hidden = true;
    if (okCount < 3) {
      toast("partial: some admin routes failed — showing last-known values");
    }
    renderAll();
  }
}

/** Send a mutation to the admin backend, then immediately re-poll. */
async function mutate(method, path, body) {
  try {
    await fetchAdmin(path, { method, body: body ? JSON.stringify(body) : undefined });
  } catch (e) {
    toast(`request failed: ${String(e.message || e)}`);
    throw e;
  } finally {
    poll();
  }
}

/** One-shot transient toast at the bottom. No new DOM node spam — reuse a single slot. */
let toastTimer = null;
function toast(msg) {
  if (!el.toast) return;
  el.toast.textContent = msg;
  el.toast.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.toast.hidden = true; }, 3500);
}

// ============================================================
// Rendering
// ============================================================

function renderAll() {
  renderStatusPill(cachedState);
  renderKeyList(cachedKeys);
  renderDetail();
  renderActivity(cachedLogs);
}

function renderStatusPill(state) {
  const s = overallStatus(state);
  el.statusPill.innerHTML = `${statusDot(s.color)}<span class="status-text">${escapeHtml(s.label)}</span>`;
  // Run/pause button icon
  const isPaused = state ? state.paused : true;
  el.runPauseBtn.innerHTML = isPaused ? play("var(--accent)") : pause("var(--accent)");
  el.runPauseBtn.title = isPaused ? "Run" : "Pause";
  el.runPauseBtn.dataset.action = isPaused ? "run" : "pause";
}

function renderKeyList(keys) {
  if (!keys || keys.length === 0) {
    el.keyList.innerHTML = `<li class="empty-row">No API keys yet. Click + to add one.</li>`;
    return;
  }
  const now = Date.now();
  const rows = keys.map((k) => {
    const st = k.state || {};
    const masked = k.apiKey || "—";
    const selected = k.id === selectedKeyId;
    const cooling = st.cooldownUntil && st.cooldownUntil > now;
    const cc = keyStateColor(st);

    const enabledToggle = st.enabled === false || k.enabled === false
      ? `<button class="enabled-toggle off" data-key-id="${escapeHtml(k.id)}" data-toggle="enable" type="button" title="Enable">${cross("var(--status-error)")}</button>`
      : `<button class="enabled-toggle on" data-key-id="${escapeHtml(k.id)}" data-toggle="disable" type="button" title="Disable">${check("var(--status-ok)")}</button>`;

    const currentMark = st.current
      ? `<span class="current-mark" title="active">${statusDot("var(--status-active)")}</span>`
      : `<span class="current-mark dim" title="inactive">${statusDot("var(--status-idle)")}</span>`;

    const priorityChip = `<span class="chip chip-priority" title="priority">p${escapeHtml(k.priority ?? "—")}</span>`;

    const cooldownBadge = cooling
      ? `<span class="cooldown-badge" data-cooldown-until="${st.cooldownUntil}">cooling …s left</span>`
      : "";

    const errPill = st.lastError && st.lastError.status
      ? `<span class="chip chip-error" title="${escapeHtml(st.lastError.body || st.cooldownReason || "")}">err ${escapeHtml(st.lastError.status)}</span>`
      : (st.cooldownReason && cooling
          ? `<span class="chip chip-error" title="${escapeHtml(st.cooldownReason)}">${escapeHtml(st.cooldownReason)}</span>`
          : "");

    return `<li class="key-card ${selected ? "selected" : ""}" data-key-id="${escapeHtml(k.id)}" style="--card-state:${cc}">
      <div class="key-card-row">
        <span class="key-mask" title="click to select">${keyIcon("var(--text-secondary)")} <code>${escapeHtml(masked)}</code></span>
        <div class="key-card-meta">
          ${currentMark}
          ${priorityChip}
          ${cooldownBadge}
          ${errPill}
        </div>
      </div>
      <div class="key-card-row sub">
        <span class="key-id">id: ${escapeHtml(k.id)}</span>
        <div class="key-card-actions">
          ${enabledToggle}
          <button class="btn btn-icon btn-tiny" data-key-id="${escapeHtml(k.id)}" data-toggle="select" type="button" title="Select as active">${swap("var(--text-secondary)")}</button>
        </div>
      </div>
    </li>`;
  });
  el.keyList.innerHTML = rows.join("");
  flash(el.keyList);
}

function renderDetail() {
  if (selectedKeyId === null) {
    el.detailEmpty.hidden = false;
    el.detailForm.hidden = true;
    return;
  }
  const k = (cachedKeys || []).find((x) => x.id === selectedKeyId);
  if (!k) {
    el.detailEmpty.hidden = false;
    el.detailForm.hidden = true;
    return;
  }
  el.detailEmpty.hidden = true;
  el.detailForm.hidden = false;

  const st = k.state || {};
  const now = Date.now();
  const cooling = st.cooldownUntil && st.cooldownUntil > now;
  const revealedRaw = revealRaw.get(k.id);
  const masked = k.apiKey || "—";
  const keyDisplay = revealedRaw || masked;
  const isRevealed = !!revealedRaw;

  const stateRow = [
    `<span class="kv"><label>requests</label><code>${Number(st.requestsServed ?? 0)}</code></span>`,
    `<span class="kv"><label>last used</label><code>${escapeHtml(relativeTime(st.lastUsedAt))}</code></span>`,
    cooling
      ? `<span class="kv"><label>cooldown</label><span class="cooldown-badge" data-cooldown-until="${st.cooldownUntil}">cooling …s left</span></span>`
      : `<span class="kv"><label>cooldown</label><code>ready</code></span>`,
    st.lastError && st.lastError.status
      ? `<span class="kv"><label>last error</label><span class="chip chip-error" title="${escapeHtml(st.lastError.body || "")}">${escapeHtml(st.lastError.status)} · ${escapeHtml(st.cooldownReason || "")}</span></span>`
      : `<span class="kv"><label>last error</label><code>—</code></span>`,
  ].join("");

  const currentMark = st.current
    ? `<span class="current-mark" title="active">${statusDot("var(--status-active)")} active</span>`
    : "";
  const disabledBadge = k.enabled === false
    ? `<span class="chip chip-disabled">disabled</span>`
    : "";

  el.detailForm.innerHTML = `
    <div class="detail-head">
      <button type="button" class="key-reveal" data-reveal-id="${escapeHtml(k.id)}" title="${isRevealed ? "hide" : "click to reveal"}">
        ${keyIcon("var(--accent)")} <code>${escapeHtml(keyDisplay)}</code>
      </button>
      <div class="detail-head-meta">
        ${currentMark}
        ${disabledBadge}
      </div>
    </div>
    <div class="detail-row"><label>id</label><code class="id-readonly">${escapeHtml(k.id)}</code></div>
    <div class="detail-state">${stateRow}</div>
    <div class="detail-fields">
      <label class="field">
        <span>priority</span>
        <input type="number" name="priority" value="${Number.isFinite(k.priority) ? escapeHtml(k.priority) : 0}" step="1"/>
      </label>
      <label class="field field-check">
        <input type="checkbox" name="enabled" ${k.enabled !== false ? "checked" : ""}/>
        <span>enabled</span>
      </label>
      <label class="field field-notes">
        <span>notes</span>
        <textarea name="notes" rows="2" placeholder="optional notes…">${escapeHtml(k.notes ?? "")}</textarea>
      </label>
    </div>
    <div class="detail-buttons">
      <button type="submit" class="btn btn-primary" data-action="save">Save changes</button>
      <button type="button" class="btn btn-secondary" data-action="select">Select as active</button>
      <button type="button" class="btn btn-secondary" data-action="reset" ${cooling ? "" : "disabled"}>Reset cooldown</button>
      <button type="button" class="btn btn-danger" data-action="remove">${trash("var(--status-error)")} Remove</button>
    </div>
  `;
}

function renderActivity(logs) {
  if (!logs || logs.length === 0) {
    el.activityList.innerHTML = `<li class="empty-row">No activity yet.</li>`;
    return;
  }
  const rows = logs.map((e) => {
    const kind = e.kind || "info";
    let icon = dot("var(--text-secondary)");
    let kindClass = "kind-info";
    if (kind === "success") { icon = check("var(--status-ok)"); kindClass = "kind-success"; }
    else if (kind === "error") { icon = cross("var(--status-error)"); kindClass = "kind-error"; }
    else if (kind === "switch") { icon = swap("var(--status-active)"); kindClass = "kind-switch"; }
    else if (kind === "rotate") { icon = rotate("var(--accent)"); kindClass = "kind-rotate"; }
    else if (kind === "info") { icon = dot("var(--text-secondary)"); kindClass = "kind-info"; }

    const time = `<time>${escapeHtml(formatTime(e.at))}</time>`;
    const modelChip = e.model ? `<span class="chip chip-model">${escapeHtml(e.model)}</span>` : "";
    const statusBadge = e.status ? `<span class="chip chip-status" data-status-class>${escapeHtml(e.status)}</span>` : "";
    const latency = (e.latencyMs !== undefined && e.latencyMs !== null) ? `<span class="chip chip-latency">${e.latencyMs}ms</span>` : "";

    return `<li class="activity-row ${kindClass}">
      <span class="act-time">${time}</span>
      <span class="act-icon">${icon}</span>
      ${modelChip}
      <span class="act-msg">${escapeHtml(e.message || "")}</span>
      ${statusBadge}
      ${latency}
    </li>`;
  });
  el.activityList.innerHTML = rows.join("");
  flash(el.activityList);
}

/** 1Hz sweep: update visible cooldown badges from their data-cooldown-until. */
function updateCooldownBadges() {
  const nodes = document.querySelectorAll("[data-cooldown-until]");
  for (const n of nodes) {
    const until = Number(n.dataset.cooldownUntil);
    if (!until) continue;
    const remaining = until - Date.now();
    if (remaining > 0) {
      n.textContent = `cooling ${Math.ceil(remaining / 1000)}s left`;
    } else {
      // Revert to ready by re-rendering detail + key list (cheap, no poll).
      n.textContent = "ready";
    }
  }
}

// ============================================================
// Interactions
// ============================================================

function onRunPauseClick() {
  const isPaused = cachedState ? cachedState.paused : true;
  const path = isPaused ? "/admin/run" : "/admin/pause";
  mutate("POST", path);
}

function onRefreshClick() {
  poll();
}

function onAddKeyClick() {
  el.addKeyError.textContent = "";
  el.addKeyForm.reset();
  try {
    el.addKeyDialog.showModal();
  } catch {
    // showModal can throw if already open; ignore.
  }
}

function onAddKeySubmit(e) {
  e.preventDefault();
  const id = el.addKeyId.value.trim();
  const apiKey = el.addKeyApiKey.value.trim();
  const priorityRaw = el.addKeyPriority.value.trim();
  const notes = el.addKeyNotes.value.trim();
  if (!id || !apiKey) {
    el.addKeyError.textContent = "id and apiKey are required";
    return;
  }
  const body = {
    id,
    apiKey,
    enabled: true,
    notes: notes || "",
  };
  const p = Number(priorityRaw);
  if (Number.isFinite(p)) body.priority = p;
  fetchAdmin("/admin/keys", { method: "POST", body: JSON.stringify(body) })
    .then(() => {
      el.addKeyDialog.close();
      el.addKeyForm.reset();
      selectedKeyId = id;
      poll();
    })
    .catch((err) => {
      el.addKeyError.textContent = `failed: ${String(err.message || err)}`;
    });
}

/** Event delegation for the dynamic detail-form inner buttons. */
function onDetailFormClick(e) {
  const t = e.target.closest("button[data-action], [data-reveal-id], [data-toggle]");
  if (!t) return;
  if (t.dataset.revealId) {
    revealKey(t.dataset.revealId);
    return;
  }
  const action = t.dataset.toggle;
  if (action === "enable") { mutate("PATCH", `/admin/keys/${encodeURIComponent(t.dataset.keyId)}`, { enabled: true }); return; }
  if (action === "disable") { mutate("PATCH", `/admin/keys/${encodeURIComponent(t.dataset.keyId)}`, { enabled: false }); return; }
  if (action === "select") { mutate("POST", `/admin/keys/${encodeURIComponent(t.dataset.keyId)}/select`); return; }
}

/** Delegated click handler on #keyList: select on card, toggle on button. */
function onKeyListClick(e) {
  const toggleBtn = e.target.closest("button[data-toggle]");
  if (toggleBtn) {
    const id = toggleBtn.dataset.keyId;
    const action = toggleBtn.dataset.toggle;
    if (action === "enable") mutate("PATCH", `/admin/keys/${encodeURIComponent(id)}`, { enabled: true });
    else if (action === "disable") mutate("PATCH", `/admin/keys/${encodeURIComponent(id)}`, { enabled: false });
    else if (action === "select") mutate("POST", `/admin/keys/${encodeURIComponent(id)}/select`);
    e.stopPropagation();
    return;
  }
  const li = e.target.closest("li.key-card[data-key-id]");
  if (li) {
    selectedKeyId = li.dataset.keyId;
    renderDetail();
    renderKeyList(cachedKeys); // refresh selected highlight
  }
}

function onDetailSubmit(e) {
  e.preventDefault();
  if (!selectedKeyId) return;
  const fd = new FormData(el.detailForm);
  const body = {
    enabled: !!fd.get("enabled"),
    priority: Number(fd.get("priority") ?? 0),
    notes: String(fd.get("notes") ?? ""),
  };
  mutate("PATCH", `/admin/keys/${encodeURIComponent(selectedKeyId)}`, body);
}

function onDetailButton(e) {
  const btn = e.target.closest("button[data-action]");
  if (!btn || btn.disabled) return;
  const action = btn.dataset.action;
  if (action === "save") {
    // handled by submit — no-op here
    return;
  }
  if (action === "select") {
    mutate("POST", `/admin/keys/${encodeURIComponent(selectedKeyId)}/select`);
    return;
  }
  if (action === "reset") {
    mutate("POST", `/admin/keys/${encodeURIComponent(selectedKeyId)}/reset`);
    return;
  }
  if (action === "remove") {
    const k = (cachedKeys || []).find((x) => x.id === selectedKeyId);
    const label = k ? k.id : selectedKeyId;
    if (!confirm(`Remove key "${label}"? This cannot be undone.`)) return;
    fetchAdmin(`/admin/keys/${encodeURIComponent(selectedKeyId)}`, { method: "DELETE" })
      .then(() => {
        revealTimers.delete(selectedKeyId);
        revealRaw.delete(selectedKeyId);
        selectedKeyId = null;
      })
      .catch((err) => toast(`remove failed: ${String(err.message || err)}`))
      .finally(poll);
    return;
  }
}

/** Reveal the raw apiKey for 5s, then revert to masked form. */
function revealKey(id) {
  // Clear any existing timer
  const prev = revealTimers.get(id);
  if (prev) {
    clearTimeout(prev);
    revealTimers.delete(id);
  }
  // If already revealed, this click hides it.
  if (revealRaw.has(id)) {
    revealRaw.delete(id);
    renderDetail();
    return;
  }
  fetchAdmin(`/admin/keys/${encodeURIComponent(id)}/reveal`)
    .then((j) => {
      if (!j || !j.apiKey) return;
      revealRaw.set(id, j.apiKey);
      renderDetail();
      const t = setTimeout(() => {
        revealRaw.delete(id);
        revealTimers.delete(id);
        if (selectedKeyId === id) renderDetail();
      }, 5000);
      revealTimers.set(id, t);
    })
    .catch((err) => toast(`reveal failed: ${String(err.message || err)}`));
}

function onLogsLimitChange() {
  logsLimit = Number(el.logsLimit.value) || 50;
  poll();
}

function onVisibilityChange() {
  if (document.hidden) {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  } else {
    poll();
    pollTimer = setInterval(poll, 1500);
  }
}

// ============================================================
// Bootstrap
// ============================================================

function cacheDom() {
  el.statusPill = $("statusPill");
  el.runPauseBtn = $("runPauseBtn");
  el.refreshBtn = $("refreshBtn");
  el.backendBanner = $("backendBanner");
  el.keyList = $("keyList");
  el.detailEmpty = $("detailEmpty");
  el.detailForm = $("detailForm");
  el.activityList = $("activityList");
  el.logsLimit = $("logsLimit");
  el.addKeyBtn = $("addKeyBtn");
  el.addKeyDialog = $("addKeyDialog");
  el.addKeyForm = $("addKeyForm");
  el.addKeyId = $("addKeyId");
  el.addKeyApiKey = $("addKeyApiKey");
  el.addKeyPriority = $("addKeyPriority");
  el.addKeyNotes = $("addKeyNotes");
  el.addKeyError = $("addKeyError");
  el.toast = $("toast");
}

function wireEvents() {
  el.runPauseBtn.addEventListener("click", onRunPauseClick);
  el.refreshBtn.addEventListener("click", onRefreshClick);
  el.addKeyBtn.addEventListener("click", onAddKeyClick);
  el.addKeyForm.addEventListener("submit", onAddKeySubmit);
  el.logsLimit.addEventListener("change", onLogsLimitChange);
  el.keyList.addEventListener("click", onKeyListClick);
  el.detailForm.addEventListener("click", onDetailButton);
  el.detailForm.addEventListener("click", onDetailFormClick);
  el.detailForm.addEventListener("submit", onDetailSubmit);
  document.addEventListener("visibilitychange", onVisibilityChange);

  // Inject brand glyph into the header link (kept layout-stable via placeholder span already in HTML).
  const brand = document.querySelector(".brand .brand-logo-slot");
  if (brand) brand.innerHTML = logoBars("var(--accent)");
  // Set initial icon buttons
  el.addKeyBtn.innerHTML = `${plus("var(--accent)")} <span>Add</span>`;
  el.refreshBtn.innerHTML = refresh("var(--text-secondary)");
}

function onDOMContentLoaded() {
  cacheDom();
  wireEvents();
  poll();
  pollTimer = setInterval(poll, 1500);
  cooldownTickTimer = setInterval(updateCooldownBadges, 1000);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", onDOMContentLoaded);
} else {
  onDOMContentLoaded();
}

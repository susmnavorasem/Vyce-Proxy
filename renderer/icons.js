// renderer/icons.js — inline-SVG icon factories. Plain ES module. No external requests.
// Each function returns an inline-SVG string. Default color "currentColor".

function svg(viewBox, width, height, inner, color, ariaHidden) {
  const aria = ariaHidden === false ? "" : " aria-hidden=\"true\"";
  return `<svg viewBox="${viewBox}" width="${width}" height="${height}" fill="${color}"${aria}>${inner}</svg>`;
}

// Brand logo: 3 vertical barcode bars, middle 30% shorter. 24x24, accent fill.
export function logoBars(color = "#7AA2FF") {
  return svg(
    "0 0 24 24",
    22,
    22,
    `<rect x="3" y="6" width="3" height="12" rx="0.5"/>
    <rect x="10.5" y="9" width="3" height="6" rx="0.5"/>
    <rect x="18" y="6" width="3" height="12" rx="0.5"/>`,
    color,
    false,
  );
}

// Play triangle.
export function play(color = "currentColor") {
  return svg(
    "0 0 16 16",
    16,
    16,
    `<path d="M4 3.2v9.6c0 .5.55.8.95.55l7.6-4.8a.65.65 0 0 0 0-1.1L4.95 2.65A.65.65 0 0 0 4 3.2z"/>`,
    color,
  );
}

// Pause: two bars.
export function pause(color = "currentColor") {
  return svg(
    "0 0 16 16",
    16,
    16,
    `<rect x="4" y="3" width="3" height="10" rx="0.7"/>
    <rect x="9" y="3" width="3" height="10" rx="0.7"/>`,
    color,
  );
}

// Refresh: circular arrow.
export function refresh(color = "currentColor") {
  return svg(
    "0 0 16 16",
    16,
    16,
    `<path d="M8 2.5a5.5 5.5 0 1 0 5.2 7.3.7.7 0 1 0-1.3.5A4.1 4.1 0 1 1 8 3.9c1.1 0 2.1.4 2.85 1.1H9.2a.7.7 0 1 0 0 1.4h3.4a.7.7 0 0 0 .7-.7V2.3a.7.7 0 1 0-1.4 0v1.45A5.45 5.45 0 0 0 8 2.5z"/>`,
    color,
  );
}

// Plus.
export function plus(color = "currentColor") {
  return svg(
    "0 0 16 16",
    16,
    16,
    `<path d="M8 2.5a.9.9 0 0 1 .9.9v3.7h3.7a.9.9 0 1 1 0 1.8H8.9v3.7a.9.9 0 1 1-1.8 0V8.9H3.4a.9.9 0 1 1 0-1.8h3.7V3.4A.9.9 0 0 1 8 2.5z"/>`,
    color,
  );
}

// Trash.
export function trash(color = "currentColor") {
  return svg(
    "0 0 16 16",
    16,
    16,
    `<path d="M6 1.5a.5.5 0 0 0-.5.5V3H3.2a.7.7 0 1 0 0 1.4h.45l.5 8.4a1 1 0 0 0 1 .95h5.7a1 1 0 0 0 1-.95l.5-8.4h.45a.7.7 0 1 0 0-1.4H10.5V2a.5.5 0 0 0-.5-.5H6zm.85 1.4h2.3V3h-2.3v-.1zM5.2 4.4h5.6l-.45 7.55H5.65L5.2 4.4z"/>`,
    color,
  );
}

// Edit (pencil).
export function edit(color = "currentColor") {
  return svg(
    "0 0 16 16",
    16,
    16,
    `<path d="M11.5 1.9a1 1 0 0 1 1.4 0l1.2 1.2a1 1 0 0 1 0 1.4l-7.4 7.4a.5.5 0 0 1-.25.13l-2.6.66a.5.5 0 0 1-.6-.6l.66-2.6a.5.5 0 0 1 .13-.25l7.46-7.38zM10.6 4l1.4 1.4 1-1L11.6 3l-1 1z"/>`,
    color,
  );
}

// Key (mask glyph).
export function key(color = "currentColor") {
  return svg(
    "0 0 16 16",
    16,
    16,
    `<path d="M11 1.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7zm0 1.4a2.1 2.1 0 1 1 0 4.2 2.1 2.1 0 0 1 0-4.2zM9.6 7.4l-5.6 5.6a.7.7 0 0 1-1-1L8.6 6.4a.7.7 0 0 1 1 1z"/>`,
    color,
  );
}

// Check.
export function check(color = "currentColor") {
  return svg(
    "0 0 16 16",
    16,
    16,
    `<path d="M13.2 4.3a.7.7 0 0 1 0 1L7 11.5a.7.7 0 0 1-1 0L3.1 8.6a.7.7 0 1 1 1-1L6.5 10l5.7-5.7a.7.7 0 0 1 1 0z"/>`,
    color,
  );
}

// Cross / X.
export function cross(color = "currentColor") {
  return svg(
    "0 0 16 16",
    16,
    16,
    `<path d="M4 3.3a.7.7 0 0 0-.5 1.2L6.8 8 3.5 11.5a.7.7 0 1 0 1 1L8 9l3.5 3.5a.7.7 0 1 0 1-1L9.2 8l3.3-3.5a.7.7 0 1 0-1-1L8 6.8 4.5 3.5a.7.7 0 0 0-.5-.2z"/>`,
    color,
  );
}

// Swap (two arrows).
export function swap(color = "currentColor") {
  return svg(
    "0 0 16 16",
    16,
    16,
    `<path d="M3.5 4.3a.7.7 0 0 1 .7-.7h6.5L9.9 2.8a.7.7 0 1 1 1-1l2.5 2.5a.7.7 0 0 1 0 1l-2.5 2.5a.7.7 0 1 1-1-1l.8-.8H5v.3a.7.7 0 1 1-1.4 0v-1a.7.7 0 0 1-.1-.2zM12.5 11.7a.7.7 0 0 1-.7.7H5.3l.8.8a.7.7 0 1 1-1 1l-2.5-2.5a.7.7 0 0 1 0-1l2.5-2.5a.7.7 0 1 1 1 1l-.8.8h6.1v-.3a.7.7 0 1 1 1.4 0v1a.7.7 0 0 1 .1.2z"/>`,
    color,
  );
}

// Rotate (circular refresh, variant for activity rotate events).
export function rotate(color = "currentColor") {
  return svg(
    "0 0 16 16",
    16,
    16,
    `<path d="M8 2.2c-2.5 0-4.6 1.6-5.3 3.9a.7.7 0 1 0 1.3.4A4.1 4.1 0 1 1 8 12.1a4.1 4.1 0 0 1-3.3-1.7h1.4a.7.7 0 1 0 0-1.4H3.2a.7.7 0 0 0-.7.7v2.9a.7.7 0 1 0 1.4 0v-1A5.5 5.5 0 1 0 8 2.2z"/>`,
    color,
  );
}

// Dot (small filled circle, for activity indicators).
export function dot(color = "currentColor") {
  return svg(
    "0 0 16 16",
    16,
    16,
    `<circle cx="8" cy="8" r="3.4"/>`,
    color,
  );
}

// statusDot: 8x8 small filled circle.
export function statusDot(color = "currentColor") {
  return `<svg viewBox="0 0 8 8" width="8" height="8" fill="${color}" aria-hidden="true"><circle cx="4" cy="4" r="3"/></svg>`;
}

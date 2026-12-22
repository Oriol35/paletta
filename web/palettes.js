// Built-in palettes, colour parsing (hex / HSV) and saved-palette storage.

export const BUILTIN = [
  { id: "dusk-8", name: "Dusk 8", colors: ["#1b1b2f", "#3e2a5c", "#8e3b6b", "#d9576a", "#f28c5b", "#f9c46b", "#7fb3a8", "#2f6f80"] },
  { id: "moss-4", name: "Moss 4", colors: ["#0f2a1d", "#2f5d3a", "#7fa650", "#d4e39b"] },
  { id: "ink-2", name: "Ink 2", colors: ["#1f1d2b", "#f1ece0"] },
  { id: "ember-5", name: "Ember 5", colors: ["#2b0f0e", "#6b1d1a", "#c2401f", "#f08a24", "#ffd27a"] },
  { id: "glacier-5", name: "Glacier 5", colors: ["#0e1a2b", "#1f4e79", "#4a90c2", "#a6d4e8", "#f0f7fa"] },
  { id: "gray-4", name: "Gray 4", colors: ["#141414", "#5a5a5a", "#a8a8a8", "#ececec"] },
  { id: "candy-6", name: "Candy 6", colors: ["#2d1b3d", "#e8486f", "#ff9e7d", "#ffe28a", "#7fd1ae", "#4f7cd6"] },
];

export const MAX_COLORS = 64;

const hex2 = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
export const rgbToHex = (r, g, b) => "#" + hex2(r) + hex2(g) + hex2(b);
export const hexToRgb = (hex) => {
  const n = parseInt(hex.slice(1), 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
};

/** RGB (0-255) to HSL: hue 0-360, saturation and lightness 0-100. */
export function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  const l = (max + min) / 2;
  let hue = 0, s = 0;
  if (d > 0) {
    s = d / (1 - Math.abs(2 * l - 1));
    hue = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    hue *= 60;
    if (hue < 0) hue += 360;
  }
  return [hue, s * 100, l * 100];
}

export function hslToRgb(hue, s, l) {
  hue = ((hue % 360) + 360) % 360;
  s /= 100;
  l /= 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] =
    hue < 60 ? [c, x, 0] : hue < 120 ? [x, c, 0] : hue < 180 ? [0, c, x] : hue < 240 ? [0, x, c] : hue < 300 ? [x, 0, c] : [c, 0, x];
  return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
}
export const hexToHsl = (hex) => rgbToHsl(...hexToRgb(hex));
export const hslToHex = (hue, s, l) => rgbToHex(...hslToRgb(hue, s, l));

/** Keeps only hex digits, uppercased, at most 6. Used by the hex field. */
export const sanitizeHex = (s) => s.replace(/[^0-9a-f]/gi, "").toUpperCase().slice(0, 6);
/** "F80" -> "FF8800"; 6-digit input is returned unchanged; anything else gives null. */
export const expandHex = (s) => (s.length === 6 ? s : s.length === 3 ? [...s].map((c) => c + c).join("") : null);

export function hsvToRgb(h, s, v) {
  h = ((h % 360) + 360) % 360;
  s /= 100;
  v /= 100;
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  const [r, g, b] =
    h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
}

const HEX_RE = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i;
const HSV_RE = /^hsv\s*\(\s*(-?\d+(?:\.\d+)?)\s*(?:deg)?\s*[,\s]\s*(\d+(?:\.\d+)?)\s*%?\s*[,\s]\s*(\d+(?:\.\d+)?)\s*%?\s*\)$/i;

/** Parses one colour: "#f80", "ff8800", "hsv(30, 100%, 100%)". Returns "#rrggbb" or null. */
export function parseColor(input) {
  const s = input.trim();
  let m = s.match(HEX_RE);
  if (m) {
    let h = m[1].toLowerCase();
    if (h.length === 3) h = [...h].map((c) => c + c).join("");
    return "#" + h;
  }
  m = s.match(HSV_RE);
  if (m) {
    const [h, sat, val] = m.slice(1).map(Number);
    if (sat > 100 || val > 100) return null;
    return rgbToHex(...hsvToRgb(h, sat, val));
  }
  return null;
}

/** Parses one colour, or a pasted list ("#111 #222, hsv(0 0 50)"). Returns [] if nothing valid. */
export function parseColors(input) {
  const one = parseColor(input);
  if (one) return [one];
  const tokens = input.match(/hsv\s*\([^)]*\)|#?\b[0-9a-f]{6}\b|#[0-9a-f]{3}\b/gi) || [];
  const out = tokens.map(parseColor);
  return out.length && out.every(Boolean) ? out : [];
}

function valid(p) {
  return (
    p && typeof p.id === "string" && typeof p.name === "string" && p.name.length <= 40 &&
    Array.isArray(p.colors) && p.colors.length >= 2 && p.colors.length <= MAX_COLORS &&
    p.colors.every((c) => typeof c === "string" && /^#[0-9a-f]{6}$/.test(c))
  );
}

// In the desktop app (Tauri) palettes go through IPC; in the browser, through the local server.
const tauri = globalThis.__TAURI__?.core;

export async function loadSaved() {
  let list;
  if (tauri) {
    list = JSON.parse(await tauri.invoke("load_palettes"));
  } else {
    const res = await fetch("/api/palettes");
    if (!res.ok) throw new Error("HTTP " + res.status);
    list = await res.json();
  }
  return Array.isArray(list) ? list.filter(valid).map((p) => ({ ...p, custom: true })) : [];
}

export async function storeSaved(list) {
  const body = JSON.stringify(list.map(({ id, name, colors }) => ({ id, name, colors })), null, 2);
  if (tauri) return tauri.invoke("save_palettes", { body });
  const res = await fetch("/api/palettes", { method: "PUT", headers: { "Content-Type": "application/json" }, body });
  if (!res.ok) throw new Error("HTTP " + res.status);
}

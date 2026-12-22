// Thin wrapper around the raw WebAssembly exports of paletta-core.
let ex = null;
let paletteKey = null;

export async function initCore() {
  const res = fetch("paletta_core.wasm");
  const { instance } = await WebAssembly.instantiateStreaming(res, {});
  ex = instance.exports;
}

const mem = () => new Uint8Array(ex.memory.buffer);

function withBuffer(bytes, fn) {
  const len = bytes.length;
  const ptr = ex.alloc(len);
  mem().set(bytes, ptr);
  try {
    return fn(ptr, len);
  } finally {
    ex.dealloc(ptr, len);
  }
}

/** Activates a palette (array of "#rrggbb"). Rebuilds the lookup table only when it changed. */
export function setPalette(hexes, lightness = 1) {
  const key = hexes.join(",") + "|" + lightness;
  if (key === paletteKey) return;
  const rgb = new Uint8Array(hexes.length * 3);
  hexes.forEach((h, i) => {
    const n = parseInt(h.slice(1), 16);
    rgb[i * 3] = n >> 16;
    rgb[i * 3 + 1] = (n >> 8) & 255;
    rgb[i * 3 + 2] = n & 255;
  });
  const err = withBuffer(rgb, (p) => ex.set_palette_ex(p, hexes.length, Math.round(lightness * 1000)));
  if (err) throw new Error("invalid palette");
  paletteKey = key;
}

/** Maps an ImageData to the active palette, in place. */
export function quantize(img, dither) {
  const data = img.data;
  const len = data.length;
  const ptr = ex.alloc(len);
  try {
    mem().set(data, ptr);
    if (ex.quantize(ptr, img.width, img.height, dither ? 1 : 0)) throw new Error("no palette set");
    data.set(mem().subarray(ptr, ptr + len));
  } finally {
    ex.dealloc(ptr, len);
  }
}

/** Dither methods, in the order of the core's METHOD_* constants. */
export const METHODS = ["none", "ordered", "blue", "floyd", "atkinson", "sierra"];

/**
 * Full pipeline, in place: smoothing -> contrast / auto levels -> dither + nearest lookup.
 * opts: { method, strength 0-100, smooth 0-100, contrast 0-200, auto }
 */
export function process(img, { method = "ordered", strength = 100, smooth = 0, contrast = 100, auto = false } = {}) {
  const data = img.data;
  const len = data.length;
  const ptr = ex.alloc(len);
  try {
    mem().set(data, ptr);
    const m = Math.max(0, METHODS.indexOf(method));
    const err = ex.process(ptr, img.width, img.height, m, strength, smooth, contrast, auto ? 1 : 0);
    if (err) throw new Error("no palette set");
    data.set(mem().subarray(ptr, ptr + len));
  } finally {
    ex.dealloc(ptr, len);
  }
}

/** k-means palette (as "#rrggbb", dark to light) from an ImageData; may return fewer than k colours. */
export function extractPalette(img, k) {
  const len = img.data.length;
  const ptr = ex.alloc(len);
  const out = ex.alloc(k * 3);
  try {
    mem().set(img.data, ptr);
    const n = ex.extract_palette(ptr, img.width, img.height, k, out);
    const rgb = mem().slice(out, out + n * 3);
    return Array.from({ length: n }, (_, i) => "#" + [...rgb.subarray(i * 3, i * 3 + 3)].map((v) => v.toString(16).padStart(2, "0")).join(""));
  } finally {
    ex.dealloc(ptr, len);
    ex.dealloc(out, k * 3);
  }
}

const enc = new TextEncoder();

/** MS-DOS time and date fields, as zip entries store them. */
export function dosStamp(date = new Date()) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, day };
}

export function zipBegin(date = new Date()) {
  const { time, day } = dosStamp(date);
  ex.zip_begin(time, day);
}

export function zipFree() {
  ex.zip_free();
}

export function zipAdd(name, bytes) {
  const nameBytes = enc.encode(name);
  const np = ex.alloc(nameBytes.length);
  const dp = ex.alloc(bytes.length);
  try {
    mem().set(nameBytes, np);
    mem().set(bytes, dp);
    const err = ex.zip_add(np, nameBytes.length, dp, bytes.length);
    if (err) throw new Error(err === 2 ? "archive too large" : "no archive open");
  } finally {
    ex.dealloc(np, nameBytes.length);
    ex.dealloc(dp, bytes.length);
  }
}

/** Finalises the archive and returns its bytes (copied out of wasm memory). */
export function zipFinish() {
  const ptr = ex.zip_finish();
  const out = mem().slice(ptr, ptr + ex.zip_len());
  ex.zip_free();
  return out;
}

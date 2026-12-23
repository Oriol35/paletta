import { initCore, extractPalette, zipBegin, zipAdd, zipFinish, zipFree, dosStamp } from "./core.js";
import { CoreWorker, Cancelled } from "./workers.js";
import { BUILTIN, loadSaved, storeSaved } from "./palettes.js";
import { initBackground } from "./background.js";
import { h, icon, hydrateIcon, $, cssZoom, RESIZE_SETTLE_MS } from "./ui.js";
import { Viewer } from "./viewer.js";
import { Loader } from "./loader.js";
import { openPaletteEditor, closePaletteEditor, isPaletteEditorOpen } from "./editor.js";

// ---------------------------------------------------------------- helpers --

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const baseName = (n) => n.replace(/\.[^.]+$/, "");
const safeName = (s) => s.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").replace(/^\.+/, "").trim().slice(0, 80);
let uid = 0;
const newId = (p) => p + (++uid).toString(36) + Math.random().toString(36).slice(2, 6);

/** Resolves false if the user cancels. */
async function download(blob, name) {
  const tauri = globalThis.__TAURI__?.core;
  if (tauri) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return tauri.invoke("save_file", bytes, { headers: { "x-file-name": encodeURIComponent(name) } });
  }
  const a = h("a", { href: URL.createObjectURL(blob), download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  return true;
}

/** Runs at most `limit` async jobs at once (image decoding is memory hungry). */
function makeQueue(limit) {
  const q = [];
  let active = 0;
  const pump = () => {
    while (active < limit && q.length) {
      const [fn, res, rej] = q.shift();
      active++;
      fn().then(res, rej).finally(() => {
        active--;
        pump();
      });
    }
  };
  return (fn) => new Promise((res, rej) => { q.push([fn, res, rej]); pump(); });
}
const decodeQueue = makeQueue(3);

// ------------------------------------------------------------------ state --

const S = {
  images: new Map(), // id -> { id, file, name, w, h, thumb, loading }
  library: [], // image ids, in import order
  batches: [], // { id, name, paletteId, items: [imageId], ...FX_DEFAULTS, lastMethod } (see "Advanced" below)
  sel: null, // selected batch id
  idx: 0, // index of the previewed image in the selected batch
  palettes: BUILTIN.map((p) => ({ ...p, colors: [...p.colors], builtin: true })),
  lastPalette: BUILTIN[0].id,
  viewMode: "side", // "side" | "single"
  showOriginal: false, // single view: which image is showing
  resultName: "Processed", // label for the processed image: the batch's palette name
  libSel: new Set(),
  libAnchor: null,
  exporting: false,
  fromImageCount: 6, // palette picker: colours to extract
};

// Per-batch processing settings ("Advanced"). `method` is the dither method; the header toggle
// switches between "none" and `lastMethod`. The same settings feed the preview and the export.
const FX_DEFAULTS = { method: "ordered", strength: 100, smooth: 0, contrast: 100, auto: false, lightness: 1 };
const METHOD_LABELS = [
  ["none", "None"],
  ["ordered", "Ordered (Bayer)"],
  ["blue", "Blue noise"],
  ["floyd", "Floyd–Steinberg"],
  ["atkinson", "Atkinson"],
  ["sierra", "Sierra Lite"],
];
const fxOf = (b) => ({ method: b.method, strength: b.strength, smooth: b.smooth, contrast: b.contrast, auto: b.auto, lightness: b.lightness });
const fxKey = (b) => Object.values(fxOf(b)).join(",");
const makeBatch = (props) => ({ ...FX_DEFAULTS, lastMethod: FX_DEFAULTS.method, items: [], ...props });
const isDithering = (b) => b.method !== "none";

const batch = (id = S.sel) => S.batches.find((b) => b.id === id) || null;
const palette = (id) => S.palettes.find((p) => p.id === id) || S.palettes[0];
const currentImage = () => {
  const b = batch();
  return b && b.items.length ? S.images.get(b.items[S.idx]) : null;
};
const batchCount = (imgId) => S.batches.reduce((n, b) => n + (b.items.includes(imgId) ? 1 : 0), 0);

// ---------------------------------------------------------------- imports --

const READABLE = /^image\/(png|jpeg|webp|gif|avif|bmp|x-ms-bmp)$/;

async function importFiles(files) {
  const ids = [];
  const bad = [];
  const jobs = [];
  for (const file of files) {
    if (!READABLE.test(file.type)) {
      bad.push(file.name);
      continue;
    }
    const img = { id: newId("i"), file, name: file.name, w: 0, h: 0, thumb: null, loading: true };
    S.images.set(img.id, img);
    S.library.push(img.id);
    ids.push(img.id);
    jobs.push(
      decodeQueue(() => readImage(img))
        .then(render)
        .catch(() => {
          bad.push(file.name);
          dropImage(img.id);
        })
    );
  }
  render();
  await Promise.all(jobs);
  if (bad.length) {
    const what = bad.length === 1 ? bad[0] : plural(bad.length, "file");
    toastError(`Couldn't read ${what}. Paletta reads PNG, JPG, WebP, GIF, AVIF and BMP.`);
  }
  render();
  return ids.filter((id) => S.images.has(id));
}

async function readImage(img) {
  const bmp = await createImageBitmap(img.file);
  try {
    img.w = bmp.width;
    img.h = bmp.height;
    const s = Math.min(1, 240 / Math.min(img.w, img.h));
    const tw = Math.max(1, Math.round(img.w * s));
    const th = Math.max(1, Math.round(img.h * s));
    const c = new OffscreenCanvas(tw, th);
    const ctx = c.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bmp, 0, 0, tw, th);
    img.thumb = URL.createObjectURL(await c.convertToBlob({ type: "image/webp", quality: 0.85 }));
    img.loading = false;
  } finally {
    bmp.close();
  }
}

/** Decodes an image at a given size and returns its pixels. */
async function pixels(img, w, h) {
  const opts = w === img.w && h === img.h ? {} : { resizeWidth: w, resizeHeight: h, resizeQuality: "high" };
  const bmp = await createImageBitmap(img.file, opts);
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  return { canvas: c, ctx, data: ctx.getImageData(0, 0, w, h) };
}

let previewCore = null;
let savingOne = false; // a single-image PNG is being rendered and saved

const jobOf = (b) => ({ colors: palette(b.paletteId).colors, lightness: b.lightness, fx: fxOf(b) });

async function renderPng(core, img, b) {
  return core.call("renderPng", { file: img.file, width: img.w, height: img.h, ...jobOf(b) });
}

// -------------------------------------------------------------- mutations --

function selectBatch(id) {
  if (S.sel !== id) {
    S.sel = id;
    S.idx = 0;
  }
  render();
}

function newBatch() {
  const n = S.batches.length + 1;
  const b = makeBatch({ id: newId("b"), name: `Batch ${n}`, paletteId: S.lastPalette });
  S.batches.push(b);
  selectBatch(b.id);
  renderNow();
  startRename(b.id);
}

function addToBatch(bid, ids) {
  const b = batch(bid);
  if (!b) return 0;
  const fresh = ids.filter((id) => S.images.has(id) && !b.items.includes(id));
  b.items.push(...fresh);
  render();
  return fresh.length;
}

function deleteBatch(bid) {
  const i = S.batches.findIndex((b) => b.id === bid);
  if (i < 0) return;
  const [b] = S.batches.splice(i, 1);
  const wasSel = S.sel === bid;
  if (wasSel) {
    S.sel = S.batches[Math.min(i, S.batches.length - 1)]?.id ?? null;
    S.idx = 0;
  }
  render();
  toast(`Deleted ${b.name}`, {
    label: "Undo",
    fn: () => {
      S.batches.splice(i, 0, b);
      if (wasSel) S.sel = b.id;
      render();
    },
  });
}

function removeFromBatch(bid, imgId) {
  const b = batch(bid);
  const i = b ? b.items.indexOf(imgId) : -1;
  if (i < 0) return;
  b.items.splice(i, 1);
  if (b.id === S.sel) S.idx = Math.min(S.idx, Math.max(0, b.items.length - 1));
  render();
  toast(`Removed ${S.images.get(imgId)?.name ?? "image"} from ${b.name}`, {
    label: "Undo",
    fn: () => {
      b.items.splice(i, 0, imgId);
      render();
    },
  });
}

/** Removes images from the library and every batch, with undo. */
function removeImages(ids) {
  const snap = ids.map((id) => ({
    id,
    lib: S.library.indexOf(id),
    img: S.images.get(id),
    in: S.batches.map((b) => [b, b.items.indexOf(id)]).filter(([, i]) => i >= 0),
  }));
  for (const id of ids) {
    S.library = S.library.filter((x) => x !== id);
    for (const b of S.batches) b.items = b.items.filter((x) => x !== id);
    S.images.delete(id);
    S.libSel.delete(id);
  }
  const b = batch();
  if (b) S.idx = Math.min(S.idx, Math.max(0, b.items.length - 1));
  render();
  const label = ids.length === 1 ? snap[0].img.name : plural(ids.length, "image");
  let undone = false;
  toast(`Removed ${label}`, {
    label: "Undo",
    fn: () => {
      undone = true;
      for (const s of [...snap].reverse()) {
        S.images.set(s.id, s.img);
        S.library.splice(Math.min(s.lib, S.library.length), 0, s.id);
        for (const [bb, i] of s.in) bb.items.splice(Math.min(i, bb.items.length), 0, s.id);
      }
      render();
    },
    onExpire: () => {
      if (!undone) snap.forEach((s) => s.img.thumb && URL.revokeObjectURL(s.img.thumb));
    },
  });
}

/** Silent removal, used when a file turns out to be unreadable. */
function dropImage(id) {
  S.library = S.library.filter((x) => x !== id);
  for (const b of S.batches) b.items = b.items.filter((x) => x !== id);
  S.images.delete(id);
  S.libSel.delete(id);
}

function step(delta) {
  const b = batch();
  if (!b || !b.items.length) return;
  S.idx = Math.max(0, Math.min(b.items.length - 1, S.idx + delta));
  render();
}

function setDither(on) {
  const b = batch();
  if (!b) return;
  b.method = on ? b.lastMethod : "none";
  render();
}

// -------------------------------------------------------------- advanced --

const FX_CONTROLS = [
  { key: "strength", label: "Strength", min: 0, max: 100, step: 1, fmt: (v) => `${v}%`, title: "Dither strength (100% = full)" },
  { key: "smooth", label: "Smoothing", min: 0, max: 100, step: 1, fmt: (v) => (v ? `${v}%` : "off"), title: "Edge-preserving smoothing before mapping; reduces speckle in foliage and noise" },
  { key: "contrast", label: "Contrast", min: 0, max: 200, step: 1, fmt: (v) => `${v}%`, title: "Contrast around mid grey (100% = unchanged)" },
  { key: "lightness", label: "Lightness", min: 0.5, max: 3, step: 0.05, fmt: (v) => Number(v).toFixed(2), title: "Weight of lightness against colour when picking the nearest palette colour (1 = default)" },
];
const advEls = {}; // key -> { input, out } built once

function buildAdvanced() {
  const body = $("adv-body");
  const rows = [];
  const method = h("select", { class: "input", id: "fx-method", "aria-label": "Dither method", onchange: () => {
    const b = batch();
    if (!b) return;
    b.method = method.value;
    if (b.method !== "none") b.lastMethod = b.method;
    render();
  } }, METHOD_LABELS.map(([v, l]) => h("option", { value: v }, l)));
  advEls.method = method;
  rows.push(h("div", { class: "adv-row" }, h("label", { for: "fx-method" }, "Dither"), method));
  const slider = (c) => {
    const input = h("input", { class: "fx", type: "range", id: "fx-" + c.key, min: c.min, max: c.max, step: c.step, title: c.title, oninput: () => {
      const b = batch();
      if (!b) return;
      b[c.key] = Number(input.value);
      out.textContent = c.fmt(b[c.key]);
      render();
    } });
    const out = h("output", { class: "ed-out", for: input.id });
    advEls[c.key] = { input, out, c };
    return h("div", { class: "adv-row" }, h("label", { for: input.id, title: c.title }, c.label), input, out);
  };
  const [strength, smooth, contrast, lightness] = FX_CONTROLS.map(slider);
  const on = h("button", { type: "button", "aria-pressed": "false", title: "Stretch the 1st to 99th percentile of lightness to the full range", onclick: () => {
    const b = batch();
    if (!b) return;
    b.auto = !b.auto;
    render();
  } }, "Auto levels");
  advEls.auto = on;
  rows.push(strength, smooth, contrast, h("div", { class: "adv-row" }, h("label", {}, "Levels"), h("div", { class: "adv-switch" }, on)), lightness);
  body.replaceChildren(...rows);
}

function setAdvancedOpen(open) {
  $("adv-toggle").setAttribute("aria-expanded", String(open));
  $("adv-body").hidden = !open;
  $("adv-reset").hidden = !open;
}

function syncAdvanced() {
  const b = batch();
  $("adv-toggle").disabled = !b;
  if (!b) return setAdvancedOpen(false);
  advEls.method.value = b.method;
  for (const k of ["strength", "smooth", "contrast", "lightness"]) {
    const { input, out, c } = advEls[k];
    if (document.activeElement !== input || input.value !== String(b[k])) input.value = b[k];
    out.textContent = c.fmt(b[k]);
  }
  advEls.strength.input.disabled = b.method === "none";
  advEls.auto.setAttribute("aria-pressed", String(b.auto));
  const modified = ["strength", "smooth", "contrast", "auto", "lightness"].some((k) => b[k] !== FX_DEFAULTS[k]) || b.method !== FX_DEFAULTS.method;
  $("adv-dot").hidden = !modified;
  $("adv-reset").disabled = !modified;
}

function resetAdvanced() {
  const b = batch();
  if (!b) return;
  Object.assign(b, FX_DEFAULTS, { lastMethod: FX_DEFAULTS.method });
  render();
}

// ---------------------------------------------------------------- render --

let renderQueued = false;
function render() {
  if (!renderQueued) {
    renderQueued = true;
    requestAnimationFrame(renderNow);
  }
}
function renderNow() {
  renderQueued = false;
  const focusKey = document.activeElement?.dataset?.key;
  renderLibrary();
  renderBatches();
  renderCarousel();
  renderChrome();
  syncZoomUI();
  updatePreview();
  if (focusKey && document.activeElement === document.body) {
    document.querySelector(`[data-key="${CSS.escape(focusKey)}"]`)?.focus();
  }
}

function renderLibrary() {
  const grid = $("library-grid");
  $("library-count").textContent = plural(S.library.length, "image");
  document.querySelector(".library").classList.toggle("empty", S.library.length === 0);
  grid.replaceChildren(
    ...S.library.map((id) => {
      const img = S.images.get(id);
      const n = batchCount(id);
      const selected = S.libSel.has(id);
      return h(
        "div",
        {
          class: "thumb" + (img.loading ? " loading" : ""),
          role: "option",
          tabindex: 0,
          draggable: "true",
          "aria-selected": String(selected),
          title: img.w ? `${img.name} · ${img.w}×${img.h}${n ? ` · in ${(n === 1 ? "1 batch" : `${n} batches`)}` : ""}` : img.name,
          dataset: { key: "lib-" + id },
          onclick: (e) => libClick(e, id),
          onkeydown: (e) => {
            if ((e.key === " " || e.key === "Enter") && e.target === e.currentTarget) {
              e.preventDefault();
              libClick(e, id, true);
            }
          },
          ondragstart: (e) => {
            if (!S.libSel.has(id)) {
              S.libSel = new Set([id]);
              S.libAnchor = id;
              render();
            }
            startDrag(e, S.library.filter((x) => S.libSel.has(x)));
          },
          ondragend: endDrag,
        },
        img.thumb && h("img", { src: img.thumb, alt: "" }),
        n > 0 && h("span", { class: "badge", title: `In ${(n === 1 ? "1 batch" : `${n} batches`)}` }, String(n)),
        h(
          "button",
          {
            class: "remove",
            type: "button",
            "aria-label": `Remove ${img.name}`,
            title: "Remove from Paletta",
            onclick: (e) => {
              e.stopPropagation();
              removeImages([id]);
            },
          },
          icon("x")
        )
      );
    })
  );
}

function libClick(e, id, toggle = false) {
  if (e.shiftKey && S.libAnchor && S.library.includes(S.libAnchor)) {
    const [a, b] = [S.library.indexOf(S.libAnchor), S.library.indexOf(id)].sort((x, y) => x - y);
    S.libSel = new Set(S.library.slice(a, b + 1));
  } else if (e.ctrlKey || e.metaKey || toggle) {
    S.libSel.has(id) ? S.libSel.delete(id) : S.libSel.add(id);
    S.libAnchor = id;
  } else {
    S.libSel = S.libSel.size === 1 && S.libSel.has(id) ? new Set() : new Set([id]);
    S.libAnchor = id;
  }
  render();
}

function strip(colors, cls = "strip", props = {}) {
  return h(cls === "strip" && props.onclick ? "button" : "span", { class: cls, ...props }, colors.map((c) => h("i", { style: { background: c } })));
}

function renderBatches() {
  const list = $("batch-list");
  $("batches-count").textContent = String(S.batches.length);
  if (renaming && list.querySelector(".batch-title-input")) return; // don't clobber an active rename
  list.replaceChildren(
    ...S.batches.map((b) => {
      const pal = palette(b.paletteId);
      const sel = b.id === S.sel;
      const li = h(
        "li",
        {
          class: "batch" + (sel ? " selected" : ""),
          tabindex: 0,
          "aria-current": sel ? "true" : null,
          "aria-label": `${b.name}, ${pal.name}, ${plural(b.items.length, "image")}`,
          dataset: { key: "batch-" + b.id, id: b.id },
          onclick: () => selectBatch(b.id),
          onkeydown: (e) => {
            if (e.target !== li) return;
            if (e.key === "Enter") selectBatch(b.id);
            if (e.key === "F2") startRename(b.id);
          },
        },
        h(
          "div",
          { class: "batch-row" },
          h("span", { class: "batch-title", title: "Double-click to rename", ondblclick: () => startRename(b.id) }, b.name),
          h("span", { class: "batch-meta" }, `${pal.name} · ${b.items.length ? plural(b.items.length, "img").replace("imgs", "img") : "empty"}`)
        ),
        strip(pal.colors, "strip", {
          type: "button",
          title: "Change palette",
          "aria-label": `Palette: ${pal.name}. Change palette`,
          onclick: (e) => {
            e.stopPropagation();
            togglePalettePicker(b.id, e.currentTarget);
          },
        }),
        !b.items.length && h("span", { class: "batch-empty" }, "Drag images here from the Library"),
        h(
          "button",
          {
            class: "batch-delete",
            type: "button",
            "aria-label": `Delete ${b.name}`,
            title: "Delete batch",
            onclick: (e) => {
              e.stopPropagation();
              deleteBatch(b.id);
            },
          },
          icon("x")
        )
      );
      wireDropTarget(li, b);
      return li;
    })
  );
}

let renaming = null;
function startRename(bid) {
  const li = document.querySelector(`.batch[data-id="${bid}"]`);
  const b = batch(bid);
  if (!li || !b) return;
  renaming = bid;
  const title = li.querySelector(".batch-title");
  const input = h("input", { class: "batch-title-input", value: b.name, maxlength: 40, "aria-label": "Batch name" });
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    renaming = null;
    if (save && input.value.trim()) b.name = input.value.trim();
    renderNow();
    document.querySelector(`.batch[data-id="${bid}"]`)?.focus();
  };
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") finish(true);
    if (e.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
  input.addEventListener("click", (e) => e.stopPropagation());
  title.replaceWith(input);
  input.focus();
  input.select();
}

function renderCarousel() {
  const b = batch();
  const ol = $("carousel");
  const items = b ? b.items : [];
  ol.replaceChildren(
    ...items.map((id, i) => {
      const img = S.images.get(id);
      const sel = i === S.idx;
      return h(
        "li",
        {
          class: "car-item",
          role: "option",
          tabindex: sel ? 0 : -1,
          draggable: "true",
          "aria-selected": String(sel),
          "aria-label": `${i + 1}. ${img.name}`,
          title: img.name,
          dataset: { key: "car-" + id },
          onclick: () => {
            S.idx = i;
            render();
          },
          ondragstart: (e) => startDrag(e, [id]),
          ondragend: endDrag,
        },
        h("div", { class: "frame" }, img.thumb && h("img", { src: img.thumb, alt: "" })),
        h("span", { class: "idx" }, String(i + 1).padStart(2, "0")),
        h(
          "button",
          {
            class: "remove",
            type: "button",
            "aria-label": `Remove ${img.name} from ${b.name}`,
            title: "Remove from this batch",
            onclick: (e) => {
              e.stopPropagation();
              removeFromBatch(b.id, id);
            },
          },
          icon("x")
        )
      );
    })
  );
  $("car-prev").disabled = !items.length || S.idx === 0;
  $("car-next").disabled = !items.length || S.idx >= items.length - 1;
  ol.children[S.idx]?.scrollIntoView({ block: "nearest" });
}

function renderChrome() {
  const b = batch();
  const img = currentImage();
  const anyItems = S.batches.some((x) => x.items.length);
  const exp = $("export-all");
  exp.disabled = !S.exporting && !anyItems;
  exp.toggleAttribute("data-exporting", S.exporting);
  if (!S.exporting) exp.querySelector(".export-label").textContent = "Export all .zip";
  exp.title = S.exporting ? "Cancel the export" : anyItems ? "Process every batch at full resolution and save a .zip" : "Add images to a batch first";
  $("download-one").disabled = !img || img.loading || savingOne;
  syncAdvanced();
  $("preview-batch").textContent = b ? b.name : "No batch";
  $("preview-meta").textContent = img
    ? `${String(S.idx + 1).padStart(2, "0")}/${String(b.items.length).padStart(2, "0")}  ${img.name}${img.w ? `  ${img.w}×${img.h}` : ""}`
    : "";
  const pal = b ? palette(b.paletteId) : null;
  S.resultName = pal ? pal.name : "Processed";
  syncCompareLabel();
  $("processed-strip").replaceChildren(...(pal ? pal.colors.map((c) => h("i", { style: { background: c } })) : []));
}

// --------------------------------------------------------------- preview --
//
// Two resolutions are used. At "fit" the image is decoded at roughly the size it is shown (fast,
// and it looks like the exported file viewed at that size). Once you zoom past that, the full
// resolution image is decoded and processed so close-ups show the real pixels.

const stageLeft = $("stage-left");
const stageRight = $("stage-right");
const canvasOriginal = document.createElement("canvas");
const canvasProcessed = document.createElement("canvas");
const loader = new Loader($("loader"), { onShow: () => setBackgroundBusy("preview", true), onHide: () => setBackgroundBusy("preview", false) });
const viewer = new Viewer({
  stages: [stageLeft, stageRight],
  canvases: [$("canvas-original"), $("canvas-processed")],
  sources: [canvasOriginal, canvasProcessed],
  onChange: () => {
    syncZoomUI();
    updatePreview();
  },
});

const srcCache = new Map(); // "id|w|h" -> ImageData (small LRU of fit-size sources)
let fullSrc = { id: null, data: null }; // the one full-resolution source we keep
let previewKey = "";
let drawnSourceKey = "";
let previewToken = 0;

async function source(img, w, h) {
  if (w === img.w && h === img.h) {
    if (fullSrc.id !== img.id) fullSrc = { id: img.id, data: (await pixels(img, w, h)).data };
    return fullSrc.data;
  }
  const key = `${img.id}|${w}|${h}`;
  if (srcCache.has(key)) {
    const v = srcCache.get(key);
    srcCache.delete(key);
    srcCache.set(key, v);
    return v;
  }
  const { data } = await pixels(img, w, h);
  srcCache.set(key, data);
  while (srcCache.size > 6) srcCache.delete(srcCache.keys().next().value);
  return data;
}

function showEmpty(title, text) {
  const el = $("preview-empty");
  el.hidden = false;
  el.replaceChildren(h("strong", {}, title), h("span", {}, text));
  $("timing").textContent = "";
  previewKey = "";
}

let previewRunning = false;
let previewQueued = false;
let windowResizing = false;
let resizeSettleTimer = 0;

addEventListener("resize", () => {
  windowResizing = true;
  clearTimeout(resizeSettleTimer);
  resizeSettleTimer = setTimeout(() => {
    windowResizing = false;
    updatePreview();
  }, RESIZE_SETTLE_MS);
});

async function updatePreview() {
  if (windowResizing) return;
  if (previewRunning) {
    previewQueued = true;
    return;
  }
  previewRunning = true;
  loader.begin();
  try {
    await updatePreviewNow();
  } finally {
    previewRunning = false;
    if (previewQueued) {
      previewQueued = false;
      updatePreview();
    } else {
      loader.end();
    }
  }
}

async function updatePreviewNow() {
  const b = batch();
  const img = currentImage();
  if (!b) return showEmpty("No batch yet", "Create a batch, give it a palette, then drag images onto it.");
  if (!img) return showEmpty("This batch is empty", "Drag images from the Library onto the batch to preview them here.");
  if (img.loading) return showEmpty("Reading image…", img.name);
  $("preview-empty").hidden = true;

  viewer.setImage(img.id, img.w, img.h);
  const { w: sw, h: sh } = viewer.stageSize();
  if (sw < 2 || sh < 2) return;

  // Resolution of the "fit" version, in device pixels, never larger than the file itself.
  const k = viewer.k();
  const f = Math.min(1, viewer.fitScale() * k);
  const full = f < 1 && viewer.scale * k > f * 1.02;
  const w = full ? img.w : Math.max(1, Math.round(img.w * f));
  const hh = full ? img.h : Math.max(1, Math.round(img.h * f));

  const pal = palette(b.paletteId);
  const key = [img.id, w, hh, pal.colors.join(""), fxKey(b)].join("|");
  if (key === previewKey) return;
  previewKey = key;
  const token = ++previewToken;

  if (w === img.w && fullSrc.id !== img.id) $("timing").textContent = "loading full size…";
  let src;
  try {
    src = await source(img, w, hh);
  } catch {
    if (token === previewToken) showEmpty("Couldn't decode this image", img.name);
    return;
  }
  if (token !== previewToken) return;
  if (fullSrc.id && fullSrc.id !== img.id) fullSrc = { id: null, data: null }; // free the previous image

  const sourceKey = `${img.id}|${w}|${hh}`;
  if (sourceKey !== drawnSourceKey) {
    canvasOriginal.width = w;
    canvasOriginal.height = hh;
    canvasOriginal.getContext("2d").putImageData(src, 0, 0);
    drawnSourceKey = sourceKey;
    viewer.draw();
  }

  const t0 = performance.now();
  const copy = new Uint8ClampedArray(src.data);
  let buf;
  try {
    previewCore ??= new CoreWorker();
    buf = await previewCore.call("process", { pixels: copy.buffer, width: w, height: hh, ...jobOf(b) }, [copy.buffer]);
  } catch (e) {
    previewKey = "";
    if (token === previewToken) toastError(`Preview failed: ${e.message}`);
    return;
  }
  if (token !== previewToken) return;
  const ms = performance.now() - t0;
  canvasProcessed.width = w;
  canvasProcessed.height = hh;
  canvasProcessed.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(buf), w, hh), 0, 0);
  viewer.draw();
  const t = ms < 10 ? ms.toFixed(1) : Math.round(ms);
  $("timing").textContent = full ? `${t} ms · full size` : `${t} ms`;
  $("timing").title = `Mapped ${w}×${hh} in ${ms.toFixed(1)} ms${full ? " (full resolution)" : ". Zoom in for full-resolution pixels. Export always runs at full resolution."}`;
}

// View mode (side by side / single) and the zoom controls.

function applyViewUI() {
  const single = S.viewMode === "single";
  const panes = $("panes");
  panes.dataset.mode = S.viewMode;
  panes.dataset.show = S.showOriginal ? "original" : "processed";
  // In single view both canvases live in the right stage; in side-by-side the original goes left.
  const home = single ? stageRight : stageLeft;
  const shownOriginal = $("canvas-original");
  if (shownOriginal.parentElement !== home) home.prepend(shownOriginal);
  $("view-side").setAttribute("aria-checked", String(!single));
  $("view-single").setAttribute("aria-checked", String(single));
  syncCompareLabel();
  stageRight.setAttribute("aria-label", single ? "Image. Press Space to flip between original and result. Scroll to zoom, drag to pan." : "Processed image. Scroll to zoom, drag to pan, double-click to toggle fit and 100%.");
  viewer.refresh();
}

function setViewMode(mode) {
  if (S.viewMode === mode) return;
  S.viewMode = mode;
  try {
    localStorage.setItem("paletta-view", mode);
  } catch {}
  applyViewUI();
}

function syncCompareLabel() {
  const single = S.viewMode === "single";
  const showingOriginal = single && S.showOriginal;
  const name = S.resultName ?? "Processed";
  const toggle = $("compare-toggle");
  $("compare-label").textContent = showingOriginal ? "Original" : name;
  toggle.tabIndex = single ? 0 : -1;
  toggle.title = single ? `Showing the ${showingOriginal ? "original" : "result"}; click or press Space to show the ${showingOriginal ? "result" : "original"}` : "";
  toggle.setAttribute("aria-label", single ? `Showing ${showingOriginal ? "original" : name}. Press to flip.` : name);
}

/** Single view: flip between the original and the processed image, keeping zoom and pan. */
function toggleCompare(force) {
  if (S.viewMode !== "single") return;
  S.showOriginal = force ?? !S.showOriginal;
  applyViewUI();
}

const formatPercent = (pct) => (pct >= 10 ? String(Math.round(pct)) : pct.toFixed(1));

/** Accepts "350", "350%" or "12.5"; anything else is null. */
function parsePercent(text) {
  const m = /^\s*(\d+(?:\.\d*)?|\.\d+)\s*%?\s*$/.exec(text);
  const n = m ? parseFloat(m[1]) : NaN;
  return n > 0 ? n : null;
}

function openZoomInput() {
  if (!currentImage() || $("panes").querySelector(".preview-empty:not([hidden])")) return;
  const input = $("zoom-input");
  const { min, max } = viewer.percentRange();
  input.value = input.dataset.start = formatPercent(viewer.percent());
  input.title = `${formatPercent(min)}–${formatPercent(max)}%. Enter to apply, Esc to cancel, ↑/↓ to step.`;
  input.classList.remove("out-of-range");
  $("zoom-level").hidden = true;
  input.hidden = false;
  input.focus();
  input.select();
}

function closeZoomInput(apply) {
  const input = $("zoom-input");
  if (input.hidden) return;
  const pct = parsePercent(input.value);
  input.hidden = true;
  $("zoom-level").hidden = false;
  if (apply && pct !== null && input.value !== input.dataset.start) viewer.zoomToPercent(pct);
  if (document.activeElement === document.body || !document.activeElement) stageRight.focus({ preventScroll: true });
  syncZoomUI();
}

function wireZoomInput() {
  const input = $("zoom-input");
  input.addEventListener("input", () => {
    // Keep digits, one decimal point with one digit after it, and a trailing %.
    let v = input.value.replace(/[^\d.%]/g, "");
    const pct = v.includes("%");
    v = v.replace(/%/g, "");
    const dot = v.indexOf(".");
    if (dot !== -1) v = v.slice(0, dot + 1) + v.slice(dot + 1).replace(/\./g, "").slice(0, 1);
    v += pct ? "%" : "";
    if (v !== input.value) {
      const caret = Math.max(0, input.selectionStart - (input.value.length - v.length));
      input.value = v;
      input.setSelectionRange(caret, caret);
    }
    const n = parsePercent(v);
    const { min, max } = viewer.percentRange();
    input.classList.toggle("out-of-range", n !== null && (n < min - 0.05 || n > max + 0.05));
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      closeZoomInput(true);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeZoomInput(false);
    } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      const n = parsePercent(input.value);
      if (n !== null) viewer.zoomToPercent(n);
      viewer.zoomStep(e.key === "ArrowUp" ? 1 : -1);
      input.value = input.dataset.start = formatPercent(viewer.percent());
      input.classList.remove("out-of-range");
      input.select();
    }
  });
  input.addEventListener("blur", () => closeZoomInput(true));
}

function syncZoomUI() {
  const pct = viewer.percent();
  $("zoom-level").textContent = `${formatPercent(pct)}%`;
  $("zoom-out").disabled = !viewer.canZoomOut();
  $("zoom-in").disabled = !viewer.canZoomIn();
  $("zoom-fit").disabled = viewer.fitted;
}

// ---------------------------------------------------------------- export --

/** Streams to disk in the desktop app, builds in memory in the browser. Resolves null if cancelled. */
async function openZipSink(name) {
  const tauri = globalThis.__TAURI__?.core;
  if (tauri) {
    const { time, day } = dosStamp();
    if (!(await tauri.invoke("export_begin", { name, dosTime: time, dosDate: day }))) return null;
    return {
      add: (file, bytes) => tauri.invoke("export_add", bytes, { headers: { "x-file-name": encodeURIComponent(file) } }),
      finish: () => tauri.invoke("export_finish").then(() => true),
      abort: () => tauri.invoke("export_abort").catch(() => {}),
    };
  }
  zipBegin();
  return {
    add: async (file, bytes) => zipAdd(file, bytes),
    finish: () => download(new Blob([zipFinish()], { type: "application/zip" }), name),
    abort: async () => zipFree(),
  };
}

let exportRun = null;

function cancelExport() {
  if (!exportRun) return;
  exportRun.cancelled = true;
  exportRun.core.terminate();
}

async function exportAll() {
  if (exportRun) return cancelExport();
  const jobs = S.batches.flatMap((b) => b.items.map((id) => [b, S.images.get(id)])).filter(([, img]) => img && !img.loading);
  if (!jobs.length) return;
  const run = (exportRun = { core: new CoreWorker(), cancelled: false });
  setBackgroundBusy("export", true);
  S.exporting = true;
  renderChrome();
  const label = $("export-all").querySelector(".export-label");
  const folders = new Map();
  const usedFolders = new Set();
  const usedNames = new Set();
  const unique = (set, name, ext = "") => {
    let n = name, i = 2;
    while (set.has((n + ext).toLowerCase())) n = `${name}-${i++}`;
    set.add((n + ext).toLowerCase());
    return n + ext;
  };
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}-${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}`;
  let sink = null;
  try {
    sink = await openZipSink(`paletta-${stamp}.zip`);
    if (!sink) return;
    for (let i = 0; i < jobs.length; i++) {
      const [b, img] = jobs[i];
      label.textContent = `Exporting ${i + 1}/${jobs.length}`;
      $("export-all").setAttribute("aria-label", `Cancel export (${i} of ${jobs.length} done)`);
      if (!folders.has(b.id)) folders.set(b.id, unique(usedFolders, safeName(b.name) || "batch"));
      const folder = folders.get(b.id);
      const png = await renderPng(run.core, img, b);
      if (run.cancelled) throw new Cancelled();
      const file = unique(usedNames, `${folder}/${safeName(baseName(img.name)) || "image"}`, ".png");
      await sink.add(file, new Uint8Array(png));
    }
    if (run.cancelled) throw new Cancelled();
    const done = sink;
    sink = null;
    if (await done.finish()) toast(`Exported ${plural(jobs.length, "image")} from ${folders.size === 1 ? "1 batch" : `${folders.size} batches`}`);
  } catch (e) {
    await sink?.abort();
    if (!run.cancelled && !(e instanceof Cancelled)) toastError(`Export failed: ${e.message ?? e}. Try fewer or smaller images.`);
  } finally {
    run.core.terminate();
    exportRun = null;
    setBackgroundBusy("export", false);
    S.exporting = false;
    $("export-all").removeAttribute("aria-label");
    renderChrome();
  }
}

async function downloadOne() {
  const b = batch();
  const img = currentImage();
  if (!b || !img || savingOne) return;
  savingOne = true;
  renderChrome();
  const core = new CoreWorker();
  try {
    const blob = new Blob([await renderPng(core, img, b)], { type: "image/png" });
    await download(blob, `${safeName(baseName(img.name)) || "image"}-${safeName(palette(b.paletteId).name).replace(/\s+/g, "-").toLowerCase()}.png`);
  } catch (e) {
    toastError(`Couldn't process ${img.name}: ${e.message}`);
  } finally {
    core.terminate();
    savingOne = false;
    renderChrome();
  }
}

// ---------------------------------------------------------- drag & drop --

let dragIds = null;

function startDrag(e, ids) {
  dragIds = ids;
  e.dataTransfer.setData("text/x-paletta", ids.join(","));
  e.dataTransfer.effectAllowed = "copy";
}
function endDrag() {
  dragIds = null;
  document.querySelectorAll(".batch.drop").forEach((el) => setDropState(el, null));
}

function setDropState(li, text) {
  li.classList.toggle("drop", text != null);
  li.querySelector(".batch-hint")?.remove();
  if (text != null) li.append(h("div", { class: "batch-hint" }, icon("arrow-down-to-line"), h("span", {}, text)));
}

function wireDropTarget(li, b) {
  const over = (e) => {
    const files = e.dataTransfer.types.includes("Files");
    if (!dragIds && !files) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (li.classList.contains("drop")) return;
    if (dragIds) {
      const n = dragIds.filter((id) => !b.items.includes(id)).length;
      setDropState(li, n ? `Release to add ${plural(n, "image")}` : "Already in this batch");
    } else {
      const n = e.dataTransfer.items.length;
      setDropState(li, `Release to import ${n ? plural(n, "file") : "files"}`);
    }
  };
  li.addEventListener("dragenter", over);
  li.addEventListener("dragover", over);
  li.addEventListener("dragleave", (e) => {
    if (!li.contains(e.relatedTarget)) setDropState(li, null);
  });
  li.addEventListener("drop", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    setDropState(li, null);
    document.body.classList.remove("dragging-files");
    if (dragIds) {
      addToBatch(b.id, dragIds);
      endDrag();
    } else if (e.dataTransfer.files.length) {
      const ids = await importFiles([...e.dataTransfer.files]);
      addToBatch(b.id, ids);
    }
  });
}

function wireWindowDrop() {
  addEventListener("dragover", (e) => {
    if (e.dataTransfer.types.includes("Files")) {
      e.preventDefault();
      document.body.classList.add("dragging-files");
    }
  });
  addEventListener("dragleave", (e) => {
    if (!e.relatedTarget) document.body.classList.remove("dragging-files");
  });
  addEventListener("drop", (e) => {
    document.body.classList.remove("dragging-files");
    if (e.dataTransfer.files.length) {
      e.preventDefault();
      importFiles([...e.dataTransfer.files]);
    }
  });
  addEventListener("paste", (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length && !e.target.closest?.("input")) importFiles(files);
  });
}

// --------------------------------------------------------- palette picker --

const pop = { batchId: null, anchor: null };

function togglePalettePicker(bid, anchor) {
  if (!$("palette-popover").hidden && pop.batchId === bid) return closePicker();
  pop.batchId = bid;
  pop.anchor = anchor;
  $("palette-popover").hidden = false;
  renderPicker();
  $("palette-popover").querySelector(".pal-row.current, .pal-row")?.focus();
}

function closePicker({ restoreFocus = true } = {}) {
  const el = $("palette-popover");
  if (el.hidden) return;
  el.hidden = true;
  const b = batch(pop.batchId);
  pop.batchId = null;
  if (b && restoreFocus) document.querySelector(`.batch[data-id="${b.id}"] .strip`)?.focus();
}

function placePicker() {
  const el = $("palette-popover");
  const anchor = document.querySelector(`.batch[data-id="${pop.batchId}"] .strip`) || pop.anchor;
  if (!anchor?.isConnected) return;
  // getBoundingClientRect is in zoomed pixels, style.left/top in unzoomed CSS pixels.
  const z = cssZoom();
  const b = anchor.getBoundingClientRect();
  const r = { left: b.left / z, right: b.right / z, top: b.top / z };
  const vw = innerWidth / z, vh = innerHeight / z;
  const w = el.offsetWidth, hh = el.offsetHeight;
  let left = r.right + 18;
  if (left + w > vw - 16) left = Math.max(16, r.left);
  const top = Math.max(16, Math.min(r.top - 12, vh - hh - 16));
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
}

function pickPalette(id) {
  const b = batch(pop.batchId);
  if (!b) return;
  b.paletteId = id;
  S.lastPalette = id;
  closePicker();
  render();
}

function renderPicker() {
  const el = $("palette-popover");
  const b = batch(pop.batchId);
  if (!b) return closePicker();
  const rowTool = (label, name, onclick) =>
    h("button", { class: "tool", type: "button", title: label, "aria-label": `${label}: ${name}`, onclick: (e) => { e.stopPropagation(); onclick(); } });

  el.replaceChildren(
    h(
      "div",
      { class: "panel-head" },
      h("h2", {}, "Palette"),
      h("button", { class: "btn icon small", type: "button", "aria-label": "Close", onclick: () => closePicker() }, icon("x"))
    ),
    h(
      "div",
      { class: "pop-body", role: "listbox", "aria-label": "Palettes" },
      S.palettes
        .filter((p) => !p.draft)
        .map((p) => {
          const edit = rowTool("Edit palette", p.name, () => startPaletteEdit(p.id));
          edit.append(icon("pencil"));
          const del = p.custom ? rowTool("Delete palette", p.name, () => deletePalette(p.id)) : null;
          del?.append(icon("trash"));
          return h(
            "div",
            {
              class: "pal-row" + (p.id === b.paletteId ? " current" : ""),
              role: "option",
              tabindex: 0,
              "aria-selected": String(p.id === b.paletteId),
              onclick: () => pickPalette(p.id),
              onkeydown: (e) => {
                if ((e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) {
                  e.preventDefault();
                  pickPalette(p.id);
                }
                if (e.key === "ArrowDown") e.currentTarget.nextElementSibling?.focus();
                if (e.key === "ArrowUp") e.currentTarget.previousElementSibling?.focus();
              },
            },
            h("span", { class: "name" }, p.name, p.edited && h("span", { class: "muted" }, "edited")),
            h("span", { class: "tools" }, h("span", { class: "muted" }, plural(p.colors.length, "color")), edit, del),
            strip(p.colors)
          );
        })
    ),
    h(
      "div",
      { class: "pop-foot" },
      h("button", { class: "btn", type: "button", onclick: () => startPaletteEdit(null, { isNew: true }) }, icon("plus"), "New palette"),
      fromImageControls()
    )
  );
  placePicker();
}

/** Count stepper + "From image" button for the picker footer. */
function fromImageControls() {
  const out = h("output", { "aria-label": "Colours to extract" }, String(S.fromImageCount));
  const minus = h("button", { type: "button", "aria-label": "Fewer colours", title: "Fewer colours", onclick: () => bump(-1) }, "−");
  const plus = h("button", { type: "button", "aria-label": "More colours", title: "More colours", onclick: () => bump(1) }, "+");
  function bump(d) {
    S.fromImageCount = Math.max(2, Math.min(16, S.fromImageCount + d));
    out.textContent = String(S.fromImageCount);
    minus.disabled = S.fromImageCount <= 2;
    plus.disabled = S.fromImageCount >= 16;
  }
  bump(0);
  const src = paletteSourceImage();
  return h(
    "div",
    { class: "from-image" },
    h("div", { class: "stepper", role: "group", "aria-label": "Number of colours" }, minus, out, plus),
    h("button", {
      class: "btn", type: "button", disabled: !src || src.loading,
      title: src ? `Build a palette from the colours of ${src.name}` : "Preview an image or select one in the Library first",
      onclick: paletteFromImage,
    }, icon("pipette"), "From image")
  );
}

/** The previewed image, else the first selected Library image. */
function paletteSourceImage() {
  const cur = currentImage();
  if (cur) return cur;
  const id = S.library.find((i) => S.libSel.has(i));
  return id ? S.images.get(id) : null;
}

async function paletteFromImage() {
  const img = paletteSourceImage();
  if (!img || img.loading) return;
  try {
    const s = Math.min(1, 128 / Math.max(img.w, img.h));
    const { data } = await pixels(img, Math.max(1, Math.round(img.w * s)), Math.max(1, Math.round(img.h * s)));
    const colors = extractPalette(data, S.fromImageCount);
    if (!colors.length) return toastError(`${img.name} has no visible pixels to take colours from.`);
    startPaletteEdit(null, { isNew: true, draft: { name: `${baseName(img.name)} palette`.slice(0, 40), colors } });
  } catch (e) {
    toastError(`Couldn't read colours from ${img.name}: ${e.message}`);
  }
}

// ------------------------------------------------------------ palette editor --
//
// The editor window edits the real palette object live, so the preview and every batch that
// uses it update while you drag a slider. Cancel puts the old values back.

let editing = null; // { p, snap, isNew, bid, prevPaletteId }

function startPaletteEdit(pid, { isNew = false, draft = null } = {}) {
  const b = batch(pop.batchId) || batch();
  closePicker({ restoreFocus: false });
  if (isPaletteEditorOpen()) closePaletteEditor();

  let p = pid ? S.palettes.find((x) => x.id === pid) : null;
  if (!p && !isNew) return;
  const prevPaletteId = b?.paletteId;
  if (isNew) {
    const base = p ?? (b ? palette(b.paletteId) : S.palettes[0]);
    p = { id: newId("u-"), name: "New palette", colors: [...base.colors], custom: true, draft: true };
    S.palettes.push(p);
  }
  const snap = { name: p.name, colors: [...p.colors] };
  if (draft) {
    p.name = draft.name;
    p.colors = [...draft.colors];
  }
  if (b) b.paletteId = p.id; // try it on the batch you opened it from
  editing = { p, snap, isNew, bid: b?.id, prevPaletteId };
  render();

  openPaletteEditor({
    title: isNew ? "New palette" : "Edit palette",
    name: p.name,
    colors: p.colors,
    base: snap.colors,
    isNew,
    canReset: !!p.builtin,
    canDuplicate: !isNew,
    onLive: (name, colors) => {
      p.name = name;
      p.colors = colors;
      render();
    },
    onReset: () => {
      const def = BUILTIN.find((x) => x.id === p.id);
      return { name: def.name, colors: [...def.colors] };
    },
    onSave: (name, colors) => {
      p.name = name;
      p.colors = colors;
      p.draft = false;
      if (p.builtin) {
        const def = BUILTIN.find((x) => x.id === p.id);
        p.edited = def.name !== name || def.colors.join() !== colors.join();
      }
      S.lastPalette = p.id;
      editing = null;
      render();
      persistPalettes();
    },
    onDuplicate: (name, colors) => {
      p.name = snap.name;
      p.colors = [...snap.colors];
      const copy = { id: newId("u-"), name: name === snap.name ? `${name} copy` : name, colors, custom: true };
      if (isNew) S.palettes.splice(S.palettes.indexOf(p), 1);
      S.palettes.push(copy);
      const bb = batch(editing?.bid);
      if (bb) bb.paletteId = copy.id;
      S.lastPalette = copy.id;
      editing = null;
      render();
      persistPalettes();
    },
    onCancel: (d, dirty) => {
      if (isNew) {
        S.palettes.splice(S.palettes.indexOf(p), 1);
      } else {
        p.name = snap.name;
        p.colors = [...snap.colors];
      }
      const bb = batch(editing?.bid);
      if (bb && prevPaletteId && S.palettes.some((x) => x.id === prevPaletteId)) bb.paletteId = prevPaletteId;
      editing = null;
      render();
      if (dirty) {
        toast(`Discarded changes to ${snap.name}`, {
          label: "Undo",
          fn: () => startPaletteEdit(isNew ? null : p.id, { isNew, draft: d }),
        });
      }
    },
  });
}

function deletePalette(id) {
  const i = S.palettes.findIndex((p) => p.id === id);
  if (i < 0 || !S.palettes[i].custom) return;
  const [p] = S.palettes.splice(i, 1);
  const users = S.batches.filter((b) => b.paletteId === id);
  users.forEach((b) => (b.paletteId = BUILTIN[0].id));
  if (S.lastPalette === id) S.lastPalette = BUILTIN[0].id;
  renderPicker();
  render();
  persistPalettes();
  toast(`Deleted ${p.name}`, {
    label: "Undo",
    fn: () => {
      S.palettes.splice(i, 0, p);
      users.forEach((b) => (b.paletteId = id));
      if (!$("palette-popover").hidden) renderPicker();
      render();
      persistPalettes();
    },
  });
}

async function persistPalettes() {
  const toSave = S.palettes.filter((p) => !p.draft && (p.custom || p.edited));
  try {
    await storeSaved(toSave);
  } catch (e) {
    toastError(`Couldn't save palettes to disk (${e.message}). They'll last until you close Paletta.`);
  }
}

// ----------------------------------------------------------------- toast --

const TOAST_MS = 6000;
const toastQueue = [];
let toastShown = null;
let toastTimer = 0;

/** Queues a message; `action` ({ label, fn, onExpire }) adds a button such as Undo. */
function toast(msg, action, kind = "info") {
  const same = (t) => t.msg === msg && !t.action && !action;
  if ((toastShown && same(toastShown)) || toastQueue.some(same)) return;
  toastQueue.push({ msg, action, kind });
  if (!toastShown) showNextToast();
}

const toastError = (msg) => toast(msg, null, "error");

function showNextToast() {
  const el = $("toast");
  toastShown = toastQueue.shift() ?? null;
  if (!toastShown) {
    el.hidden = true;
    return;
  }
  const { msg, action, kind } = toastShown;
  el.classList.toggle("error", kind === "error");
  el.replaceChildren(
    ...[h("span", {}, msg),
    action &&
      h("button", {
        class: "btn",
        type: "button",
        onclick: () => {
          clearTimeout(toastTimer);
          toastShown = null;
          action.fn();
          showNextToast();
        },
      }, action.label)].filter(Boolean)
  );
  el.hidden = false;
  startToastTimer();
}

function startToastTimer() {
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastShown?.action?.onExpire?.();
    showNextToast();
  }, TOAST_MS);
}

// ----------------------------------------------------------------- theme --

let redrawBackground = () => {};
let setBackgroundBusy = () => {};
const prefersDark = matchMedia("(prefers-color-scheme: dark)");
const isDark = () => (document.documentElement.dataset.theme || (prefersDark.matches ? "dark" : "light")) === "dark";
function syncThemeIcon() {
  hydrateIcon($("theme-toggle").querySelector("svg"), isDark() ? "sun" : "moon");
  $("theme-toggle").setAttribute("aria-label", isDark() ? "Switch to light mode" : "Switch to dark mode");
}
function toggleTheme() {
  const next = isDark() ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem("paletta-theme", next);
  } catch {}
  syncThemeIcon();
  redrawBackground();
}

// ------------------------------------------------------------- keyboard --

let swallowSpaceUp = false;
let pointerDown = false;
let mouseFocused = null; // the element a click focused; Space never acts on it

function isTextField(t) {
  if (t.closest("textarea, select, [contenteditable]")) return true;
  return t.tagName === "INPUT" && !["range", "checkbox", "radio", "button", "submit", "color", "file"].includes(t.type);
}

/**
 * Space flips the single view unless a control was reached with the keyboard (Tab, arrows): that
 * control keeps its own Space. After a click on a button, slider or thumbnail, Space no longer
 * re-presses it; inside the palette picker and editor it then does nothing.
 */
function onSpace(e) {
  if (e.key !== " " || e.ctrlKey || e.metaKey || e.altKey) return;
  const t = e.target;
  if (isTextField(t)) return;
  const control = t.closest("button, input, a[href], label, [tabindex]:not(.vp-stage)");
  if (control && t !== mouseFocused) return;
  e.preventDefault();
  e.stopPropagation();
  swallowSpaceUp = true;
  if (e.repeat || isPaletteEditorOpen() || !$("palette-popover").hidden) return;
  if (S.viewMode === "single" && currentImage()) toggleCompare();
}

function onKey(e) {
  const t = e.target;
  if (e.key === "Escape") {
    if (isPaletteEditorOpen()) {
      e.preventDefault();
      return closePaletteEditor();
    }
    if (!$("palette-popover").hidden) return closePicker();
  }
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "o") {
    e.preventDefault();
    if (!isPaletteEditorOpen()) $("file-input").click();
    return;
  }
  const ctrlStep = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -1, ArrowRight: 1 }[e.key];
  const inText = t.closest("input, textarea, select, [contenteditable]");
  if (ctrlStep && e.ctrlKey && !e.altKey && !e.shiftKey && !isPaletteEditorOpen() && $("palette-popover").hidden) {
    // Ctrl+←/→ keeps its word-jump meaning inside text fields.
    if (inText && (e.key === "ArrowLeft" || e.key === "ArrowRight")) return;
    e.preventDefault();
    return step(ctrlStep);
  }
  if (inText) return;
  if (t.closest("#palette-popover, #palette-editor") || e.ctrlKey || e.metaKey || e.altKey) return;
  const inLibrary = t.closest("#library-grid");
  switch (e.key) {
    case "ArrowUp":
    case "k":
      if (inLibrary) return;
      e.preventDefault();
      step(-1);
      break;
    case "ArrowDown":
    case "j":
      if (inLibrary) return;
      e.preventDefault();
      step(1);
      break;
    case "v":
      setViewMode(S.viewMode === "side" ? "single" : "side");
      break;
    case "0":
      viewer.fit();
      break;
    case "1":
      viewer.zoomToPercent(100);
      break;
    case "%":
      e.preventDefault();
      openZoomInput();
      break;
    case "+":
    case "=":
      viewer.zoomStep(1);
      break;
    case "-":
    case "_":
      viewer.zoomStep(-1);
      break;
    case "s":
      if (!e.repeat && !$("download-one").disabled) downloadOne();
      break;
    case "d":
      if (batch()) setDither(!isDithering(batch()));
      break;
    case "a":
      if (S.libSel.size && batch()) {
        addToBatch(S.sel, S.library.filter((id) => S.libSel.has(id)));
      }
      break;
    case "Delete":
    case "Backspace":
      if (inLibrary && S.libSel.size) {
        e.preventDefault();
        removeImages(S.library.filter((id) => S.libSel.has(id)));
      } else if (t.closest("#carousel, .preview") && currentImage()) {
        e.preventDefault();
        removeFromBatch(S.sel, currentImage().id);
      }
      break;
  }
}

// ------------------------------------------------------------------ boot --

async function boot() {
  document.querySelectorAll("svg[data-icon]").forEach((s) => hydrateIcon(s));
  const background = initBackground($("bg"), isDark);
  redrawBackground = background.redraw;
  setBackgroundBusy = background.setBusy;
  prefersDark.addEventListener("change", () => {
    syncThemeIcon();
    redrawBackground();
  });
  syncThemeIcon();

  const fileInput = $("file-input");
  // The pickers are <label for="file-input">, so mouse clicks open the native dialog without
  // a scripted click (some browsers/webviews block those). Keyboard needs a small assist.
  $("toast").addEventListener("pointerenter", () => clearTimeout(toastTimer));
  $("toast").addEventListener("pointerleave", () => toastShown && startToastTimer());
  $("dropzone").addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      fileInput.click();
    }
  });
  fileInput.addEventListener("change", () => {
    importFiles([...fileInput.files]);
    fileInput.value = "";
  });
  $("theme-toggle").addEventListener("click", toggleTheme);
  $("new-batch").addEventListener("click", newBatch);
  $("export-all").addEventListener("click", exportAll);
  $("download-one").addEventListener("click", downloadOne);
  buildAdvanced();
  $("adv-toggle").addEventListener("click", () => setAdvancedOpen($("adv-body").hidden));
  $("adv-reset").addEventListener("click", resetAdvanced);
  $("car-prev").addEventListener("click", () => step(-1));
  $("car-next").addEventListener("click", () => step(1));
  addEventListener("pointerdown", () => (pointerDown = true), true);
  // Cleared a task later, so focus moved by the click handler itself (a re-render) still counts as the click's.
  addEventListener("pointerup", () => setTimeout(() => (pointerDown = false)), true);
  addEventListener("pointercancel", () => (pointerDown = false), true);
  addEventListener("focusin", (e) => (mouseFocused = pointerDown ? e.target : null));
  addEventListener("keydown", onSpace, true);
  addEventListener("keydown", onKey);
  addEventListener("keyup", (e) => {
    if (e.key === " " && swallowSpaceUp) {
      e.preventDefault();
      swallowSpaceUp = false;
    }
  });
  $("view-side").addEventListener("click", () => setViewMode("side"));
  $("view-single").addEventListener("click", () => setViewMode("single"));
  $("compare-toggle").addEventListener("click", () => toggleCompare());
  $("zoom-out").addEventListener("click", () => viewer.zoomStep(-1));
  $("zoom-in").addEventListener("click", () => viewer.zoomStep(1));
  $("zoom-fit").addEventListener("click", () => viewer.fit());
  $("zoom-level").addEventListener("click", openZoomInput);
  wireZoomInput();
  try {
    if (localStorage.getItem("paletta-view") === "single") S.viewMode = "single";
  } catch {}
  applyViewUI();
  addEventListener("mousedown", (e) => {
    if (!$("palette-popover").hidden && !e.target.closest("#palette-popover, .strip")) closePicker();
  });
  addEventListener("resize", () => !$("palette-popover").hidden && placePicker());
  new ResizeObserver(() => updatePreview()).observe($("panes"));
  wireWindowDrop();

  S.batches.push(makeBatch({ id: newId("b"), name: "Batch 1", paletteId: BUILTIN[0].id }));
  S.sel = S.batches[0].id;

  try {
    await initCore();
  } catch (e) {
    showEmpty("Couldn't start the image engine", `WebAssembly failed to load (${e.message}). Rebuild with ./build.sh.`);
    return;
  }
  renderNow();

  try {
    for (const saved of await loadSaved()) {
      const existing = S.palettes.find((p) => p.id === saved.id);
      if (existing?.builtin) Object.assign(existing, { name: saved.name, colors: saved.colors, edited: true });
      else if (!existing) S.palettes.push(saved);
    }
    render();
  } catch (e) {
    toastError(`Couldn't load saved palettes (${e.message}).`);
  }
}

boot();

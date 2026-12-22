// Floating palette editor: swatch list, HSL sliders, a hex field that only accepts hex
// digits, an eyedropper (Chromium) and the native colour picker. The window is draggable,
// non-modal, and edits apply live through `onLive` so the preview updates while you drag.

import { h, icon, $, cssZoom } from "./ui.js";
import { MAX_COLORS, hexToHsl, hslToHex, sanitizeHex, expandHex, parseColors } from "./palettes.js";

const MIN_COLORS = 2;
const WIDTH = 344;

let win = null; // the <div id="palette-editor"> while open
let st = null; // session state
let pos = null; // current window position (css px); re-centred on every opening

export const isPaletteEditorOpen = () => !!st;

/**
 * opts: {
 *   title, name, colors, base?: string[]   // colors shown as "was" in the preview chip
 *   isNew, canReset, canDuplicate,
 *   onLive(name, colors), onSave(name, colors), onDuplicate(name, colors),
 *   onReset() -> { name, colors }, onCancel(draft, dirty)
 * }
 */
export function openPaletteEditor(opts) {
  win = $("palette-editor");
  st = {
    opts,
    name: opts.name,
    colors: [...opts.colors],
    base: JSON.stringify([opts.name, opts.base ?? opts.colors]),
    was: [...(opts.base ?? opts.colors)],
    sel: 0,
    hsl: [0, 0, 0],
    refs: {},
  };
  st.hsl = hexToHsl(st.colors[0]);
  build();
  win.hidden = false;
  place(true);
  (opts.isNew ? st.refs.name : st.refs.hex).focus();
  st.refs[opts.isNew ? "name" : "hex"].select();
}

/** Closes without saving; reports the discarded draft through onCancel. */
export function closePaletteEditor() {
  if (!st) return;
  const { opts } = st;
  const draft = { name: st.name, colors: [...st.colors] };
  const dirty = JSON.stringify([draft.name, draft.colors]) !== st.base;
  hide();
  opts.onCancel(draft, dirty);
}

function hide() {
  if (win) win.hidden = true;
  st = null;
}

// ------------------------------------------------------------------ build --

const SLIDERS = [
  { key: "h", label: "H", max: 360, unit: "°", title: "Hue" },
  { key: "s", label: "S", max: 100, unit: "%", title: "Saturation" },
  { key: "l", label: "L", max: 100, unit: "%", title: "Lightness" },
];

function build() {
  const { opts, refs } = st;

  const title = h(
    "div",
    { class: "panel-head window-title", title: "Drag to move" },
    h("h2", {}, opts.title),
    h("button", { class: "btn icon small", type: "button", "aria-label": "Close without saving", title: "Close without saving (Esc)", onclick: closePaletteEditor }, icon("x"))
  );
  wireDrag(title);

  refs.name = h("input", {
    class: "input",
    id: "ed-name",
    value: st.name,
    maxlength: 40,
    placeholder: "Palette name",
    autocomplete: "off",
    spellcheck: "false",
    oninput: (e) => {
      st.name = e.target.value;
      refs.name.removeAttribute("aria-invalid");
      live();
    },
  });

  refs.swatches = h("div", { class: "ed-swatches", role: "listbox", "aria-label": "Colors in this palette" });
  refs.count = h("span", { class: "muted ed-count" });

  // Preview chip: new colour on top, the colour as it was when the editor opened below.
  refs.chipNew = h("span", { class: "ed-chip-new" });
  refs.chipOld = h("span", { class: "ed-chip-old" });
  const chip = h("div", { class: "ed-chip", title: "New colour (top) and original (bottom)" }, refs.chipNew, refs.chipOld);

  refs.hex = h("input", {
    class: "input ed-hex",
    id: "ed-hex",
    maxlength: 6,
    inputmode: "text",
    autocomplete: "off",
    autocapitalize: "characters",
    spellcheck: "false",
    "aria-label": "Hex colour",
    placeholder: "RRGGBB",
  });
  wireHex(refs.hex);

  refs.eye = "EyeDropper" in window
    ? h("button", { class: "btn icon ed-tool", type: "button", title: "Pick a colour from anywhere on screen", "aria-label": "Pick colour from screen", onclick: eyedrop }, icon("pipette"))
    : null;
  refs.native = h("input", { type: "color", class: "visually-hidden", id: "ed-native", tabindex: -1, "aria-hidden": "true", oninput: (e) => setColor(e.target.value) });
  const nativeBtn = h("label", { class: "btn icon ed-tool", for: "ed-native", title: "Open the system colour picker", "aria-label": "Open colour picker" }, icon("palette"));

  refs.remove = h("button", { class: "btn icon ed-tool", type: "button", title: "Remove this colour (Delete)", "aria-label": "Remove colour", onclick: removeColor }, icon("trash"));

  refs.sliders = SLIDERS.map((def) => {
    const input = h("input", {
      type: "range",
      class: "hsl",
      min: 0,
      max: def.max,
      step: 1,
      "aria-label": def.title,
      oninput: () => {
        st.hsl[def.key === "h" ? 0 : def.key === "s" ? 1 : 2] = +input.value;
        setColor(hslToHex(...st.hsl), { keepHsl: true });
      },
    });
    const out = h("output", { class: "ed-out" });
    return { def, input, out, row: h("div", { class: "ed-slider" }, h("span", { class: "ed-axis", title: def.title }, def.label), input, out) };
  });

  const footLeft = h(
    "div",
    { class: "ed-foot-left" },
    opts.canReset &&
      h("button", { class: "btn icon", type: "button", title: "Reset to the built-in colours", "aria-label": "Reset to default", onclick: reset }, icon("rotate-ccw")),
    opts.canDuplicate &&
      h("button", { class: "btn icon", type: "button", title: "Save as a new palette and keep the original", "aria-label": "Save as copy", onclick: duplicate }, icon("copy"))
  );

  win.replaceChildren(
    title,
    h(
      "div",
      { class: "ed-body" },
      h("div", { class: "field" }, h("label", { for: "ed-name" }, "Name"), refs.name),
      h("div", { class: "field" }, h("div", { class: "ed-row" }, h("label", {}, "Colors"), refs.count), refs.swatches),
      h(
        "div",
        { class: "ed-color" },
        chip,
        h(
          "div",
          { class: "ed-fields" },
          h(
            "div",
            { class: "ed-hexrow" },
            h("span", { class: "ed-hash", "aria-hidden": "true" }, "#"),
            refs.hex,
            refs.eye,
            nativeBtn,
            refs.native,
            refs.remove
          ),
          refs.sliders.map((s) => s.row)
        )
      ),
      h("div", { class: "hint" }, "Type or paste hex (a list adds several), drag the sliders, or pick from the screen.")
    ),
    h(
      "div",
      { class: "pop-foot ed-foot" },
      footLeft,
      h("span", { class: "ed-spacer" }),
      h("button", { class: "btn", type: "button", onclick: closePaletteEditor }, "Cancel"),
      h("button", { class: "btn primary", type: "button", onclick: save }, icon("check"), "Save")
    )
  );

  win.onkeydown = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closePaletteEditor();
    } else if (e.key === "Enter" && e.target === refs.name) {
      e.preventDefault();
      refs.hex.focus();
    }
  };

  renderSwatches();
  renderColor();
}

// ---------------------------------------------------------------- swatches --

function renderSwatches() {
  const { refs, colors, sel } = st;
  refs.swatches.replaceChildren(
    ...colors.map((c, i) =>
      h("button", {
        type: "button",
        class: "ed-sw",
        role: "option",
        "aria-selected": String(i === sel),
        "aria-label": `Color ${i + 1}: ${c.toUpperCase()}`,
        tabindex: i === sel ? 0 : -1,
        title: c.toUpperCase(),
        style: { background: c },
        onclick: () => select(i),
        onkeydown: (e) => {
          if (e.key === "ArrowRight" || e.key === "ArrowDown") select(Math.min(colors.length - 1, i + 1), true);
          else if (e.key === "ArrowLeft" || e.key === "ArrowUp") select(Math.max(0, i - 1), true);
          else if (e.key === "Delete" || e.key === "Backspace") removeColor();
          else return;
          e.preventDefault();
        },
      })
    ),
    h(
      "button",
      {
        type: "button",
        class: "ed-sw ed-add",
        title: colors.length >= MAX_COLORS ? `A palette holds up to ${MAX_COLORS} colors` : "Add a color",
        "aria-label": "Add color",
        disabled: colors.length >= MAX_COLORS,
        onclick: addColor,
      },
      icon("plus")
    )
  );
  refs.count.textContent = `${colors.length} / ${MAX_COLORS}`;
  refs.remove.disabled = colors.length <= MIN_COLORS;
  refs.remove.title = colors.length <= MIN_COLORS ? `A palette needs at least ${MIN_COLORS} colors` : "Remove this color (Delete)";
}

function select(i, focus = false) {
  st.sel = i;
  st.hsl = hexToHsl(st.colors[i]);
  renderSwatches();
  renderColor();
  if (focus) st.refs.swatches.children[i]?.focus();
}

function addColor() {
  if (st.colors.length >= MAX_COLORS) return;
  let [hue, s, l] = st.hsl;
  // A related-but-different colour: rotate the hue; greys have no hue, so shift lightness instead.
  if (s < 8) l = (l + 28) % 101;
  else hue = (hue + 38) % 360;
  st.colors.push(hslToHex(hue, s, l));
  select(st.colors.length - 1);
  live();
  st.refs.swatches.children[st.sel]?.focus();
}

function removeColor() {
  if (st.colors.length <= MIN_COLORS) return;
  st.colors.splice(st.sel, 1);
  select(Math.min(st.sel, st.colors.length - 1), true);
  live();
}

// ------------------------------------------------------------------ colour --

/** Sets the selected colour. keepHsl: the change came from a slider, so don't re-derive HSL (it would jump hue at grey). */
function setColor(hex, { keepHsl = false, fromHex = false } = {}) {
  hex = hex.toLowerCase();
  st.colors[st.sel] = hex;
  if (!keepHsl) st.hsl = hexToHsl(hex);
  const sw = st.refs.swatches.children[st.sel];
  if (sw) {
    sw.style.background = hex;
    sw.title = hex.toUpperCase();
    sw.setAttribute("aria-label", `Color ${st.sel + 1}: ${hex.toUpperCase()}`);
  }
  renderColor({ skipHex: fromHex });
  live();
}

function renderColor({ skipHex = false } = {}) {
  const { refs, hsl } = st;
  const hex = st.colors[st.sel];
  refs.chipNew.style.background = hex;
  refs.chipOld.style.background = st.was[st.sel] ?? hex;
  refs.native.value = hex;
  if (!skipHex) {
    refs.hex.value = hex.slice(1).toUpperCase();
    refs.hex.removeAttribute("aria-invalid");
  }
  const [hue, s, l] = hsl;
  const hh = Math.round(hue), ss = Math.round(s), ll = Math.round(l);
  const track = [
    `linear-gradient(90deg, ${[0, 60, 120, 180, 240, 300, 360].map((x) => `hsl(${x} ${Math.max(ss, 35)}% ${Math.min(Math.max(ll, 30), 70)}%)`).join(", ")})`,
    `linear-gradient(90deg, hsl(${hh} 0% ${ll}%), hsl(${hh} 100% ${ll}%))`,
    `linear-gradient(90deg, #000, hsl(${hh} ${ss}% 50%), #fff)`,
  ];
  refs.sliders.forEach((sl, i) => {
    const v = [hh, ss, ll][i];
    if (document.activeElement !== sl.input || +sl.input.value !== v) sl.input.value = v;
    sl.input.style.setProperty("--track", track[i]);
    sl.out.textContent = `${v}${sl.def.unit}`;
  });
}

// --------------------------------------------------------------- hex field --

function wireHex(el) {
  // Block anything that isn't a hex digit before it reaches the field.
  el.addEventListener("beforeinput", (e) => {
    if (e.inputType.startsWith("insert") && e.inputType !== "insertFromPaste" && e.data && /[^0-9a-f]/i.test(e.data)) e.preventDefault();
  });
  // Pasting: a single colour fills the field, a list of colours is appended to the palette.
  el.addEventListener("paste", (e) => {
    e.preventDefault();
    const text = e.clipboardData?.getData("text") ?? "";
    const many = parseColors(text);
    if (many.length > 1) return addMany(many);
    const v = sanitizeHex(text);
    if (!v) return;
    el.setRangeText(v, el.selectionStart, el.selectionEnd, "end");
    el.value = sanitizeHex(el.value);
    onHexInput();
  });
  // Safety net for drops, autofill and IME: strip whatever slipped through, keep the caret.
  el.addEventListener("input", () => {
    const clean = sanitizeHex(el.value);
    if (clean !== el.value) {
      const caret = el.selectionStart ?? clean.length;
      el.value = clean;
      el.setSelectionRange(Math.min(caret, clean.length), Math.min(caret, clean.length));
    }
    onHexInput();
  });
  el.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      commitHex();
    }
  });
  el.addEventListener("blur", commitHex);
  el.addEventListener("focus", () => el.select());
}

function onHexInput() {
  const el = st.refs.hex;
  if (el.value.length === 6) {
    el.removeAttribute("aria-invalid");
    setColor("#" + el.value, { fromHex: true });
  } else {
    el.setAttribute("aria-invalid", "true");
  }
}

/** Enter/blur: expand shorthand (F80), or restore the current colour if the text is unusable. */
function commitHex() {
  if (!st) return;
  const el = st.refs.hex;
  const full = expandHex(el.value);
  if (full) {
    el.value = full;
    if ("#" + full.toLowerCase() !== st.colors[st.sel]) setColor("#" + full);
  } else {
    el.value = st.colors[st.sel].slice(1).toUpperCase();
  }
  el.removeAttribute("aria-invalid");
}

function addMany(cols) {
  const room = MAX_COLORS - st.colors.length;
  const take = cols.slice(0, room);
  if (!take.length) return;
  st.colors.push(...take);
  select(st.colors.length - take.length);
  live();
}

async function eyedrop() {
  try {
    const { sRGBHex } = await new window.EyeDropper().open();
    if (st && /^#[0-9a-f]{6}$/i.test(sRGBHex)) setColor(sRGBHex);
  } catch {
    // Escape or a blocked eyedropper: nothing to do.
  }
}

// ---------------------------------------------------------------- actions --

function live() {
  st.opts.onLive(st.name, [...st.colors]);
}

function save() {
  const name = st.name.trim();
  if (!name) {
    st.refs.name.setAttribute("aria-invalid", "true");
    st.refs.name.focus();
    return;
  }
  const { opts } = st;
  const colors = [...st.colors];
  hide();
  opts.onSave(name, colors);
}

function duplicate() {
  const { opts } = st;
  const name = st.name.trim() || "Palette";
  const colors = [...st.colors];
  hide();
  opts.onDuplicate(name, colors);
}

function reset() {
  const def = st.opts.onReset();
  st.name = def.name;
  st.colors = [...def.colors];
  st.refs.name.value = def.name;
  st.sel = Math.min(st.sel, st.colors.length - 1);
  st.hsl = hexToHsl(st.colors[st.sel]);
  renderSwatches();
  renderColor();
  live();
}

// ------------------------------------------------------------ window drag --

function place(center = false) {
  const z = cssZoom();
  const vw = innerWidth / z, vh = innerHeight / z;
  // offsetWidth/Height are layout (css px) sizes, independent of the html zoom.
  const w = win.offsetWidth || WIDTH, hgt = win.offsetHeight;
  if (center || !pos) pos = { left: (vw - w) / 2, top: (vh - hgt) / 2 };
  clampPos(vw, vh);
  win.style.left = `${pos.left}px`;
  win.style.top = `${pos.top}px`;
}

// Keeps the whole window inside the viewport; a window taller than the viewport pins to the top.
function clampPos(vw, vh) {
  const w = win.offsetWidth || WIDTH, hgt = win.offsetHeight;
  pos.left = Math.max(8, Math.min(vw - w - 8, pos.left));
  pos.top = Math.max(8, Math.min(vh - hgt - 8, pos.top));
}

function wireDrag(handle) {
  handle.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.closest("button")) return;
    const z = cssZoom();
    const start = { x: e.clientX, y: e.clientY, left: pos.left, top: pos.top };
    handle.setPointerCapture(e.pointerId);
    handle.classList.add("dragging");
    const move = (ev) => {
      pos.left = start.left + (ev.clientX - start.x) / z;
      pos.top = start.top + (ev.clientY - start.y) / z;
      clampPos(innerWidth / z, innerHeight / z);
      win.style.left = `${pos.left}px`;
      win.style.top = `${pos.top}px`;
    };
    const up = () => {
      handle.classList.remove("dragging");
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  });
}

addEventListener("resize", () => {
  if (st && pos) place();
});

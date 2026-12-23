// Pan/zoom viewport shared by the preview panes. One view state ({ scale, x, y }) is applied to
// every canvas, so in side-by-side mode both images always show exactly the same region.
//
// Units: x/y/scale are in CSS pixels of the stage (scale = CSS px per image px). Device pixels
// per image pixel is scale * devicePixelRatio * cssZoom().


import { cssZoom } from "./ui.js";

const MARGIN = 12; // breathing room around the image at "fit"
const MAX_DEVICE_ZOOM = 48; // device pixels per image pixel
const WHEEL_STEP = 0.15; // accumulated log-zoom that moves the wheel one stop above 100%
// Zoom stops for the buttons and +/- keys, in device pixels per image pixel. Whole multiples
// from 1 up keep every image pixel the same size on screen.
const STOPS = [0.25, 1 / 3, 0.5, 2 / 3, 1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48];

export class Viewer {
  /** @param {{ stages: HTMLElement[], canvases: HTMLCanvasElement[], sources: HTMLCanvasElement[], onChange: () => void }} o */
  constructor({ stages, canvases, sources, onChange }) {
    this.stages = stages; // [left, right]; the right one is always visible
    this.canvases = canvases; // on screen, one per source; each sits in a stage
    this.sources = sources; // the pixels (any resolution: drawn over the image's full size)
    this.onChange = onChange;
    this.id = null;
    this.iw = 0;
    this.ih = 0;
    this.scale = 1;
    this.x = 0;
    this.y = 0;
    this.fitted = true;
    this.last = { w: 0, h: 0 };
    this.notifyQueued = false;
    this.drag = null;

    for (const st of stages) this.wire(st);
    const ro = new ResizeObserver(() => this.resized());
    stages.forEach((s) => ro.observe(s));
  }

  // ---------------------------------------------------------------- geometry --

  stageSize() {
    const s = this.stages[1];
    return { w: s.clientWidth, h: s.clientHeight };
  }
  /** Device pixels per CSS pixel. */
  k() {
    return (devicePixelRatio || 1) * cssZoom();
  }
  fitScale() {
    const { w, h } = this.stageSize();
    if (!this.iw || w < 1 || h < 1) return 1;
    return Math.max(0.0005, Math.min((w - 2 * MARGIN) / this.iw, (h - 2 * MARGIN) / this.ih));
  }
  /** Fit, or actual size when the image is small enough that fit is larger. */
  minScale() {
    return Math.min(this.fitScale(), 1 / this.k());
  }
  maxScale() {
    return Math.max(this.fitScale() * 2, MAX_DEVICE_ZOOM / this.k());
  }
  /** Zoom as a percentage of device pixels (100 = one image pixel per screen pixel). */
  percent() {
    return this.scale * this.k() * 100;
  }
  canZoomIn() {
    return this.iw > 0 && this.scale < this.maxScale() * 0.999;
  }
  canZoomOut() {
    return this.iw > 0 && this.scale > this.minScale() * 1.001;
  }

  // ------------------------------------------------------------------ state --

  /** Tells the viewer which image is on screen. A different image resets to "fit"; the same one keeps the view. */
  setImage(id, w, h) {
    if (id === this.id && w === this.iw && h === this.ih) return;
    this.id = id;
    this.iw = w;
    this.ih = h;
    this.fit();
  }

  fit() {
    this.scale = this.fitScale();
    this.fitted = true;
    this.center();
    this.apply();
  }

  center() {
    const { w, h } = this.stageSize();
    this.x = (w - this.iw * this.scale) / 2;
    this.y = (h - this.ih * this.scale) / 2;
  }

  clamp() {
    const { w, h } = this.stageSize();
    const iw = this.iw * this.scale, ih = this.ih * this.scale;
    this.x = iw <= w ? (w - iw) / 2 : Math.min(0, Math.max(w - iw, this.x));
    this.y = ih <= h ? (h - ih) / 2 : Math.min(0, Math.max(h - ih, this.y));
  }

  /** Zooms to `scale`, keeping the image point under (cx, cy) fixed. Defaults to the stage centre. */
  zoomAt(scale, cx, cy) {
    if (!this.iw) return;
    const { w, h } = this.stageSize();
    cx ??= w / 2;
    cy ??= h / 2;
    const fit = this.fitScale();
    scale = Math.min(this.maxScale(), Math.max(this.minScale(), scale));
    if (Math.abs(scale - fit) / fit < 0.004) return this.fit();
    const ix = (cx - this.x) / this.scale;
    const iy = (cy - this.y) / this.scale;
    this.scale = scale;
    this.x = cx - ix * scale;
    this.y = cy - iy * scale;
    this.fitted = false;
    this.clamp();
    this.apply();
  }

  zoomBy(factor, cx, cy) {
    this.zoomAt(this.scale * factor, cx, cy);
  }

  /** Zoom stops in scale units, ascending, within the allowed range. Fit and the maximum count as stops. */
  stops() {
    const k = this.k();
    const min = this.minScale(), max = this.maxScale();
    const fit = this.fitScale();
    return [...STOPS.map((s) => s / k).filter((s) => Math.abs(s / fit - 1) > 0.1), fit, max]
      .filter((s) => s >= min * 0.999 && s <= max * 1.001)
      .sort((a, b) => a - b);
  }

  /** Steps to the next zoom stop in `dir` (1 in, -1 out). Fit counts as a stop. */
  zoomStep(dir) {
    if (!this.iw) return;
    const stops = this.stops();
    const next = dir > 0 ? stops.find((s) => s > this.scale * 1.01) : stops.findLast((s) => s < this.scale * 0.99);
    if (next !== undefined) this.zoomAt(next);
  }

  /**
   * Wheel zoom: smooth below 100%, stopping exactly at 100%; from there up it moves between the
   * whole-pixel stops (and fit), so the zoom never lands on an uneven size that needs correcting.
   */
  wheelZoom(logDelta, cx, cy) {
    const k = this.k();
    const device = this.scale * k;
    const stepped = device > 1.001 || (device > 0.999 && logDelta > 0);
    if (!stepped) {
      this.wheelAcc = 0;
      let next = this.scale * Math.exp(logDelta);
      if (device < 0.999 && next * k > 0.97) next = 1 / k; // 100% is a stop on the way in
      return this.zoomAt(next, cx, cy);
    }
    if (Math.sign(logDelta) !== Math.sign(this.wheelAcc || 0)) this.wheelAcc = 0;
    this.wheelAcc = (this.wheelAcc || 0) + logDelta;
    const n = Math.floor(Math.abs(this.wheelAcc) / WHEEL_STEP);
    if (!n) return;
    const dir = Math.sign(this.wheelAcc);
    this.wheelAcc -= dir * n * WHEEL_STEP;
    const stops = this.stops().filter((st) => st * k >= 0.999);
    const i = dir > 0 ? stops.findIndex((st) => st > this.scale * 1.01) : stops.findLastIndex((st) => st < this.scale * 0.99);
    if (i < 0) return;
    const next = stops[Math.max(0, Math.min(stops.length - 1, i + dir * (n - 1)))];
    this.zoomAt(next, cx, cy);
  }

  /** Lowest and highest zoom, as percentages of device pixels. */
  percentRange() {
    const k = this.k() * 100;
    return { min: this.minScale() * k, max: this.maxScale() * k };
  }

  /** Zooms to `pct` percent of device pixels, clamped to the allowed range. */
  zoomToPercent(pct) {
    this.zoomAt(pct / 100 / this.k());
  }

  /** One image pixel per device pixel (or 2x fit for small images that already exceed that). */
  actual(cx, cy) {
    this.zoomAt(Math.max(1 / this.k(), this.fitScale() * 2), cx, cy);
  }

  /** Re-measures after a layout change (window resize, view-mode switch). */
  refresh() {
    this.resized();
  }

  resized() {
    const { w, h } = this.stageSize();
    if (!this.iw || w < 1 || h < 1) {
      this.last = { w, h };
      return;
    }
    if (this.fitted) {
      this.fit();
    } else {
      // Keep the image point at the centre of the stage where it was.
      const cx = (this.last.w / 2 - this.x) / this.scale;
      const cy = (this.last.h / 2 - this.y) / this.scale;
      this.scale = Math.max(this.minScale(), Math.min(this.maxScale(), this.scale));
      this.x = w / 2 - cx * this.scale;
      this.y = h / 2 - cy * this.scale;
      this.clamp();
      this.apply();
    }
    this.last = { w, h };
  }

  apply() {
    this.draw();
    const { w, h } = this.stageSize();
    const pannable = this.iw * this.scale > w + 1 || this.ih * this.scale > h + 1;
    for (const s of this.stages) s.classList.toggle("pannable", pannable);
    this.queueNotify();
  }

  /** Call after a source's pixels change. */
  draw() {
    const k = this.k();
    this.canvases.forEach((c, i) => {
      const src = this.sources[i];
      const stage = c.parentElement;
      const sw = stage.clientWidth, sh = stage.clientHeight;
      const cw = Math.max(1, Math.round(sw * k)), ch = Math.max(1, Math.round(sh * k));
      if (c.width !== cw || c.height !== ch) {
        c.width = cw;
        c.height = ch;
        c.style.width = `${sw}px`;
        c.style.height = `${sh}px`;
      }
      const ctx = c.getContext("2d");
      ctx.clearRect(0, 0, cw, ch);
      if (!this.iw || !src.width || !src.height || getComputedStyle(c).visibility === "hidden") return;
      const dx = Math.round(this.x * k), dy = Math.round(this.y * k);
      const dw = Math.round(this.iw * this.scale * k), dh = Math.round(this.ih * this.scale * k);
      ctx.imageSmoothingEnabled = dw < src.width;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(src, dx, dy, dw, dh);
    });
  }

  queueNotify() {
    if (this.notifyQueued) return;
    this.notifyQueued = true;
    requestAnimationFrame(() => {
      this.notifyQueued = false;
      this.onChange();
    });
  }

  // ----------------------------------------------------------------- events --

  point(e, stage) {
    const r = stage.getBoundingClientRect();
    const z = cssZoom();
    return { x: (e.clientX - r.left) / z, y: (e.clientY - r.top) / z };
  }

  wire(stage) {
    stage.addEventListener(
      "wheel",
      (e) => {
        if (!this.iw) return;
        e.preventDefault();
        let dy = e.deltaY;
        if (e.deltaMode === 1) dy *= 16;
        else if (e.deltaMode === 2) dy *= 400;
        const p = this.point(e, stage);
        this.wheelZoom(-dy * (e.ctrlKey ? 0.012 : 0.0018), p.x, p.y);
      },
      { passive: false }
    );

    stage.addEventListener("pointerdown", (e) => {
      if (!this.iw || (e.button !== 0 && e.button !== 1)) return;
      e.preventDefault();
      stage.focus({ preventScroll: true });
      stage.setPointerCapture(e.pointerId);
      this.drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, x0: this.x, y0: this.y, z: cssZoom() };
      stage.classList.add("panning");
    });
    stage.addEventListener("pointermove", (e) => {
      const d = this.drag;
      if (!d || d.id !== e.pointerId) return;
      this.x = d.x0 + (e.clientX - d.sx) / d.z;
      this.y = d.y0 + (e.clientY - d.sy) / d.z;
      this.clamp();
      this.apply();
    });
    const end = (e) => {
      if (this.drag?.id !== e.pointerId) return;
      this.drag = null;
      stage.classList.remove("panning");
    };
    stage.addEventListener("pointerup", end);
    stage.addEventListener("pointercancel", end);

    stage.addEventListener("dblclick", (e) => {
      if (!this.iw) return;
      const p = this.point(e, stage);
      if (this.scale > this.fitScale() * 1.05) this.fit();
      else this.actual(p.x, p.y);
    });
  }
}

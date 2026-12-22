// Pan/zoom viewport shared by the preview panes. One view state ({ scale, x, y }) is applied to
// every canvas, so in side-by-side mode both images always show exactly the same region.
//
// Units: x/y/scale are in CSS pixels of the stage (scale = CSS px per image px). Device pixels
// per image pixel is scale * devicePixelRatio * cssZoom().

import { cssZoom } from "./ui.js";

const MARGIN = 12; // breathing room around the image at "fit"
const MAX_DEVICE_ZOOM = 48; // device pixels per image pixel

export class Viewer {
  /** @param {{ stages: HTMLElement[], canvases: HTMLCanvasElement[], onChange: () => void }} o */
  constructor({ stages, canvases, onChange }) {
    this.stages = stages; // [left, right]; the right one is always visible
    this.canvases = canvases;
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
  minScale() {
    return this.fitScale();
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
    for (const c of this.canvases) {
      c.style.width = `${w}px`;
      c.style.height = `${h}px`;
    }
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
    scale = Math.min(this.maxScale(), Math.max(fit, scale));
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
      this.scale = Math.max(this.fitScale(), Math.min(this.maxScale(), this.scale));
      this.x = w / 2 - cx * this.scale;
      this.y = h / 2 - cy * this.scale;
      this.clamp();
      this.apply();
    }
    this.last = { w, h };
  }

  apply() {
    // Snap the translation to device pixels so zoomed pixels stay crisp.
    const k = this.k();
    const tx = Math.round(this.x * k) / k;
    const ty = Math.round(this.y * k) / k;
    const t = `translate(${tx}px, ${ty}px) scale(${this.scale})`;
    for (const c of this.canvases) c.style.transform = t;
    const { w, h } = this.stageSize();
    const pannable = this.iw * this.scale > w + 1 || this.ih * this.scale > h + 1;
    for (const s of this.stages) s.classList.toggle("pannable", pannable);
    this.queueNotify();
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
        this.zoomBy(Math.exp(-dy * (e.ctrlKey ? 0.012 : 0.0018)), p.x, p.y);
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

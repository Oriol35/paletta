import { PaintScene, SIZE } from "./loader-scene.js";
import { cssZoom } from "./ui.js";

const SHOW_AFTER_MS = 400;
const FPS = 15;
const SCENE_SHARE = 0.42;

/** The "Painting…" overlay over the preview, shown only when work takes longer than a moment. */
export class Loader {
  constructor(el, { onShow = () => {}, onHide = () => {} } = {}) {
    this.el = el;
    this.onShow = onShow;
    this.onHide = onHide;
    this.canvas = el.querySelector("canvas");
    this.dots = el.querySelector(".loader-dots");
    this.reduced = matchMedia("(prefers-reduced-motion: reduce)");
    this.scene = null;
    this.pending = 0;
    this.timer = 0;
  }

  /** Call when slow work starts; the overlay appears if it is still running after a short delay. */
  begin() {
    if (!this.el.hidden || this.pending) return;
    this.pending = setTimeout(() => this.show(), SHOW_AFTER_MS);
  }

  end() {
    clearTimeout(this.pending);
    this.pending = 0;
    clearInterval(this.timer);
    this.timer = 0;
    if (!this.el.hidden) this.onHide();
    this.el.hidden = true;
  }

  show() {
    this.pending = 0;
    this.scene ??= new PaintScene();
    this.el.hidden = false;
    this.onShow();
    this.draw();
    if (!this.reduced.matches) {
      this.timer = setInterval(() => {
        this.scene.step();
        this.draw();
      }, 1000 / FPS);
    }
  }

  draw() {
    const k = (devicePixelRatio || 1) * cssZoom();
    const room = Math.min(this.el.clientWidth, this.el.clientHeight) * SCENE_SHARE;
    const scale = Math.max(2, Math.floor((room * k) / SIZE));
    const side = SIZE * scale;
    if (this.canvas.width !== side) {
      this.canvas.width = this.canvas.height = side;
      this.canvas.style.width = this.canvas.style.height = `${side / k}px`;
    }
    const brush = getComputedStyle(this.el).getPropertyValue("--loader-brush").trim() || "#3b2f45";
    this.scene.draw(this.canvas.getContext("2d"), scale, brush);
    this.dots.textContent = ".".repeat(1 + (Math.floor(this.scene.frame / 4) % 3));
  }
}

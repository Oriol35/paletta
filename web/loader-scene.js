export const SIZE = 44;
export const PAINTS = ["#e53b3b", "#f5d63d", "#3fb34f", "#3cc4d6", "#3a5fd9", "#d63fbf"];
export const PALETTE_COLOR = "#f4e8e7";

const AREA = { x0: 4, y0: 4, x1: 39, y1: 27 };
const BOARD = { cx: 22, cy: 36, rx: 9, ry: 5 };
const BRUSH_SPRITE = [
  "........##",
  ".......###",
  "......###.",
  ".....###..",
  "...####...",
  "...W##....",
  "..WWW#....",
  "..WWW.....",
  "..W.......",
];
const BRUSH_TIP = [2, 8];
const TIP_MIN = [2, 8];
const TIP_MAX = [SIZE - 8, SIZE - 1];

const SHAPE_C = [20, 17];
const SHAPE_R = 7;
const COLOR_ORDER = [0, 3, 1, 4, 2, 5];

const TRAVEL = 10, DESCEND = 3, DIP = 4, RISE = 4, CLIMB = 10, PAINT = 14, HOLD = 7;
const CYCLE = TRAVEL + DESCEND + DIP + RISE + CLIMB + PAINT + HOLD;
const CLEAN = TRAVEL + DESCEND + DIP + RISE;

const WOBBLE = ["squash", "squash", "squash", "squash", "stretch", "stretch", "normal", "flat", "normal", "stretch", "normal"];
const BLOB = {
  normal: [[0, 0], [1, 0], [0, -1], [1, -1]],
  squash: [[-1, 0], [0, 0], [1, 0], [2, 0]],
  flat: [[-1, 0], [0, 0], [1, 0], [2, 0], [0, -1], [1, -1]],
  stretch: [[0, 0], [1, 0], [0, -1], [1, -1], [0, -2]],
};

const lerp = (a, b, u) => a + (b - a) * u;
const ease = (u) => (u < 0.5 ? 2 * u * u : 1 - 2 * (1 - u) * (1 - u));
const hash = (x, y, k) => ((x * 73856093) ^ (y * 19349663) ^ (k * 83492791)) >>> 0;

function mix(a, b, u) {
  const pa = parseInt(a.slice(1), 16), pb = parseInt(b.slice(1), 16);
  const ch = (shift) => Math.round(lerp((pa >> shift) & 255, (pb >> shift) & 255, u)).toString(16).padStart(2, "0");
  return `#${ch(16)}${ch(8)}${ch(0)}`;
}

function polygon(n, r, turn = -Math.PI / 2) {
  const pts = Array.from({ length: n }, (_, i) => [SHAPE_C[0] + r * Math.cos(turn + (i * 2 * Math.PI) / n), SHAPE_C[1] + r * Math.sin(turn + (i * 2 * Math.PI) / n)]);
  return [...pts, pts[0]];
}

function star() {
  const outer = polygon(5, SHAPE_R + 1.5).slice(0, 5);
  return [0, 2, 4, 1, 3, 0].map((i) => outer[i]);
}

const STROKES = [
  { kind: "arc", cx: SHAPE_C[0], cy: SHAPE_C[1], r: SHAPE_R, a0: -Math.PI / 2, a1: (3 * Math.PI) / 2 },
  { kind: "line", pts: polygon(4, SHAPE_R * 1.3, -Math.PI / 4) },
  { kind: "line", pts: polygon(3, SHAPE_R + 1) },
  { kind: "line", pts: polygon(4, SHAPE_R) },
  { kind: "line", pts: polygon(6, SHAPE_R) },
  { kind: "line", pts: star() },
];
for (const st of STROKES) if (st.pts) st.lens = st.pts.slice(1).map((q, i) => Math.hypot(q[0] - st.pts[i][0], q[1] - st.pts[i][1]));

export const LOOP_FRAMES = CYCLE * STROKES.length;

/** Point at `u` (0–1) along a stroke, at even speed. */
function strokePoint(st, u) {
  if (st.kind === "arc") {
    const a = lerp(st.a0, st.a1, u);
    return [st.cx + st.r * Math.cos(a), st.cy + st.r * Math.sin(a)];
  }
  let d = u * st.lens.reduce((a, b) => a + b, 0);
  let i = 0;
  while (i < st.lens.length - 1 && d > st.lens[i]) d -= st.lens[i++];
  const v = Math.min(1, d / st.lens[i]);
  return [lerp(st.pts[i][0], st.pts[i + 1][0], v), lerp(st.pts[i][1], st.pts[i + 1][1], v)];
}

/** The palette's pixels, cleaned of one-pixel nubs and notches. */
function buildPaletteMask() {
  const { rx, ry } = BOARD;
  const inside = (u, v) =>
    (u / (rx + 0.5)) ** 2 + (v / (ry + 0.3)) ** 2 <= 1 &&
    ((u - rx * 1.05) / 2.6) ** 2 + ((v - ry * 0.15) / 1.9) ** 2 >= 1 &&
    ((u - rx * 0.42) / 1.3) ** 2 + ((v - ry * 0.45) / 1) ** 2 >= 1;
  const cells = new Set();
  for (let v = -Math.ceil(ry) - 1; v <= Math.ceil(ry) + 1; v++) for (let u = -Math.ceil(rx) - 1; u <= Math.ceil(rx) + 1; u++) if (inside(u, v)) cells.add(`${u},${v}`);
  const neighbours = (u, v) => [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([a, b]) => cells.has(`${u + a},${v + b}`)).length;
  for (let pass = 0; pass < 2; pass++) {
    for (const key of [...cells]) {
      const [u, v] = key.split(",").map(Number);
      if (neighbours(u, v) <= 1) cells.delete(key);
    }
    for (let v = -Math.ceil(ry); v <= Math.ceil(ry); v++) for (let u = -Math.ceil(rx); u <= Math.ceil(rx); u++) if (neighbours(u, v) === 4) cells.add(`${u},${v}`);
  }
  return [...cells].map((key) => key.split(",").map(Number));
}

const PALETTE_MASK = buildPaletteMask();
const PALETTE_KEYS = new Set(PALETTE_MASK.map(([u, v]) => `${u},${v}`));
const BLOB_NUDGE = { 2: [-3, 0] };
const BLOB_SPOTS = PAINTS.map((_, i) => {
  const a = ((95 + (i * 235) / (PAINTS.length - 1)) * Math.PI) / 180;
  const [nx, ny] = BLOB_NUDGE[i] ?? [0, 0];
  return [Math.round(0.58 * BOARD.rx * Math.cos(a)) + nx, Math.round(0.5 * BOARD.ry * Math.sin(a) + 0.5) + ny];
});

/** The painting loop: a brush dipping into a palette and tracing shapes. Pure state; draws into any 2D context. */
export class PaintScene {
  constructor() {
    this.frame = 0;
    this.strokes = [];
    this.drops = [];
    this.splats = [];
    this.contact = {};
    this.pose = null;
    for (let i = 0; i < LOOP_FRAMES; i++) this.step();
  }

  board() {
    const { phase, p } = this.pose ?? {};
    const react = phase === "dip" && p >= 1 ? 1 : phase === "rise" && p === 0 ? -1 : 0;
    return { cx: BOARD.cx, cy: BOARD.cy + react };
  }

  onBoard(b, x, y) {
    return PALETTE_KEYS.has(`${x - b.cx},${y - b.cy}`);
  }

  blobs(b) {
    return BLOB_SPOTS.map(([u, v], i) => ({ i, color: PAINTS[i], x: b.cx + u, y: b.cy + v }));
  }

  computePose() {
    const k = Math.floor(this.frame / CYCLE);
    let p = this.frame % CYCLE;
    const blob = this.blobs(this.board())[COLOR_ORDER[k % COLOR_ORDER.length]];
    const st = STROKES[k % STROKES.length];
    const [fx, fy] = strokePoint(STROKES[(k + STROKES.length - 1) % STROKES.length], 1);
    const [sx, sy] = strokePoint(st, 0);
    const from = { x: fx, y: fy }, start = { x: sx, y: sy };
    const hover = { x: blob.x, y: blob.y - 5 }, touch = { x: blob.x, y: blob.y - 1 };
    const at = (a, c, u, lift = 0) => ({ x: Math.round(lerp(a.x, c.x, ease(u))), y: Math.round(lerp(a.y, c.y, ease(u)) - Math.sin(Math.PI * u) * lift) });
    const prevColor = PAINTS[COLOR_ORDER[(k + COLOR_ORDER.length - 1) % COLOR_ORDER.length]];
    const base = { k, blob, st, prevColor };

    if (p < TRAVEL) return { ...base, phase: "travel", p, tip: at(from, hover, (p + 1) / TRAVEL, 3) };
    p -= TRAVEL;
    if (p < DESCEND) return { ...base, phase: "descend", p, tip: at(hover, touch, (p + 1) / DESCEND) };
    p -= DESCEND;
    if (p < DIP) return { ...base, phase: "dip", p, tip: { x: touch.x, y: touch.y + (p === 1 || p === 2 ? 1 : 0) } };
    p -= DIP;
    if (p < RISE) return { ...base, phase: "rise", p, tip: at(touch, hover, (p + 1) / RISE) };
    p -= RISE;
    if (p < CLIMB) return { ...base, phase: "climb", p, tip: at(hover, start, (p + 1) / CLIMB, 4) };
    p -= CLIMB;
    if (p < PAINT) {
      const [x, y] = strokePoint(st, (p + 1) / PAINT);
      return { ...base, phase: "paint", p, tip: { x: Math.round(x), y: Math.round(y) } };
    }
    const [ex, ey] = strokePoint(st, 1);
    return { ...base, phase: "hold", p: p - PAINT, tip: { x: Math.round(ex), y: Math.round(ey - Math.min(2, p - PAINT)) } };
  }

  /** Keeps the brush sprite inside the scene and works out the bristles' colour. */
  finishPose(pose) {
    const x = Math.max(TIP_MIN[0], Math.min(TIP_MAX[0], pose.tip.x));
    const y = Math.max(TIP_MIN[1], Math.min(TIP_MAX[1], pose.tip.y));
    const tipColor = pose.phase === "travel" || pose.phase === "descend" ? pose.prevColor : pose.phase === "dip" ? mix(pose.prevColor, pose.blob.color, (pose.p + 1) / DIP) : pose.blob.color;
    return { ...pose, tip: { x, y }, tipColor };
  }

  step() {
    this.frame++;
    this.pose = this.finishPose(this.computePose());
    const { phase, p, tip, blob, k, st } = this.pose;
    const loopFrame = this.frame % LOOP_FRAMES;

    if (phase === "dip" && p === 0) this.contact[blob.i] = this.frame;
    if ((phase === "rise" || (phase === "climb" && p === 1)) && hash(loopFrame, 3, 3) % 3 !== 0) {
      this.drops.push({ x: tip.x + (hash(loopFrame, 5, 5) % 2), y: tip.y + 1, vy: 0, color: blob.color });
    }

    if (phase === "paint") {
      let s = this.strokes.find((x) => x.k === k);
      if (!s) {
        s = { k, color: blob.color, px: [], seen: new Set() };
        this.strokes.push(s);
      }
      for (let sub = 0; sub < 4; sub++) {
        const [fx, fy] = strokePoint(st, (p + sub / 4) / PAINT);
        for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
          const x = Math.round(fx) + dx, y = Math.round(fy) + dy;
          if (x < AREA.x0 || x > AREA.x1 || y < AREA.y0 || y > AREA.y1 || s.seen.has(`${x},${y}`)) continue;
          s.seen.add(`${x},${y}`);
          s.px.push([x, y]);
        }
      }
    } else if (phase !== "hold") {
      const done = { travel: 0, descend: TRAVEL, dip: TRAVEL + DESCEND, rise: TRAVEL + DESCEND + DIP }[phase];
      const progress = done === undefined ? 1 : (done + p + 1) / CLEAN;
      for (const s of this.strokes) if (s.k < k) s.cleaned = progress;
      this.strokes = this.strokes.filter((s) => s.k === k || (s.cleaned ?? 0) < 1);
    }

    const b = this.board();
    for (const d of this.drops) {
      d.vy += 0.45;
      d.y += d.vy;
      if (d.vy > 0.6 && this.onBoard(b, Math.round(d.x), Math.round(d.y))) {
        d.landed = true;
        this.splats.push({ dx: Math.round(d.x) - b.cx, dy: Math.round(d.y) - b.cy, color: d.color, at: this.frame });
      }
    }
    this.drops = this.drops.filter((d) => !d.landed && d.y < SIZE);
    this.splats = this.splats.filter((s) => this.frame - s.at < 14);
  }

  /** Draws the current frame, `scale` device pixels per art pixel; `brush` is the handle colour. */
  draw(ctx, scale, brush) {
    const px = (x, y, color, alpha = 1) => {
      if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return;
      ctx.globalAlpha = alpha;
      ctx.fillStyle = color;
      ctx.fillRect(x * scale, y * scale, scale, scale);
    };
    ctx.clearRect(0, 0, SIZE * scale, SIZE * scale);

    for (const st of this.strokes) {
      for (let i = Math.floor((st.cleaned ?? 0) * st.px.length); i < st.px.length; i++) px(st.px[i][0], st.px[i][1], st.color);
    }

    const b = this.board();
    for (const [dx, dy] of PALETTE_MASK) px(b.cx + dx, b.cy + dy, PALETTE_COLOR);
    for (const sp of this.splats) {
      const age = this.frame - sp.at;
      px(b.cx + sp.dx, b.cy + sp.dy, sp.color, age < 8 ? 1 : 1 - (age - 8) / 6);
    }
    for (const bl of this.blobs(b)) {
      const since = this.contact[bl.i] ? this.frame - this.contact[bl.i] : Infinity;
      for (const [dx, dy] of BLOB[since < WOBBLE.length ? WOBBLE[since] : "normal"]) px(bl.x + dx, bl.y + dy, bl.color);
    }
    for (const d of this.drops) px(Math.round(d.x), Math.round(d.y), d.color);

    const { tip, tipColor } = this.pose;
    BRUSH_SPRITE.forEach((row, sy) => {
      [...row].forEach((cell, sx) => {
        if (cell !== ".") px(tip.x + sx - BRUSH_TIP[0], tip.y + sy - BRUSH_TIP[1], cell === "W" ? tipColor : brush);
      });
    });
    ctx.globalAlpha = 1;
  }
}

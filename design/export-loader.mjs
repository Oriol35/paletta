import { spawn } from "node:child_process";
import { PaintScene, LOOP_FRAMES, SIZE } from "../web/loader-scene.js";

const BRUSH = { dark: "#8a7896", light: "#3b2f45" };
const FPS = 15;

const theme = process.argv[2] === "light" ? "light" : "dark";
const scale = Number(process.argv[3]) || 8;
const out = process.argv[4] || `design/loader-${theme}.webm`;
const side = SIZE * scale;

/** A minimal 2D context that paints opaque-or-faded squares into an RGBA buffer. */
function rasterContext(buf) {
  let fill = [0, 0, 0], alpha = 1;
  return {
    clearRect: () => buf.fill(0),
    set fillStyle(hex) {
      const n = parseInt(hex.slice(1), 16);
      fill = [n >> 16, (n >> 8) & 255, n & 255];
    },
    set globalAlpha(a) {
      alpha = Math.max(0, Math.min(1, a));
    },
    fillRect(x, y, w, h) {
      for (let py = y; py < y + h; py++) {
        for (let px = x; px < x + w; px++) {
          const i = (py * side + px) * 4;
          const under = buf[i + 3] / 255;
          const a = alpha + under * (1 - alpha);
          for (let c = 0; c < 3; c++) buf[i + c] = a ? Math.round((fill[c] * alpha + buf[i + c] * under * (1 - alpha)) / a) : 0;
          buf[i + 3] = Math.round(a * 255);
        }
      }
    },
  };
}

const ffmpeg = spawn("ffmpeg", [
  "-y", "-loglevel", "error",
  "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${side}x${side}`, "-r", String(FPS), "-i", "-",
  "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-lossless", "1", "-auto-alt-ref", "0",
  out,
], { stdio: ["pipe", "inherit", "inherit"] });

const scene = new PaintScene();
const buf = new Uint8ClampedArray(side * side * 4);
const ctx = rasterContext(buf);
for (let f = 0; f < LOOP_FRAMES; f++) {
  scene.step();
  scene.draw(ctx, scale, BRUSH[theme]);
  if (!ffmpeg.stdin.write(Buffer.from(buf.buffer))) await new Promise((r) => ffmpeg.stdin.once("drain", r));
}
ffmpeg.stdin.end();
ffmpeg.on("close", (code) => {
  if (code) process.exit(code);
  console.log(`${out}: ${LOOP_FRAMES} frames, ${side}×${side}, ${FPS} fps, ${(LOOP_FRAMES / FPS).toFixed(1)} s loop`);
});

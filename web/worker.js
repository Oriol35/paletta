import { initCore, setPalette, process } from "./core.js";

const ready = initCore();

const ops = {
  process({ pixels, width, height, colors, lightness, fx }) {
    const img = { data: new Uint8ClampedArray(pixels), width, height };
    setPalette(colors, lightness);
    process(img, fx);
    return img.data.buffer;
  },

  async renderPng({ file, width, height, colors, lightness, fx }) {
    const bmp = await createImageBitmap(file);
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0, width, height);
    bmp.close();
    const img = ctx.getImageData(0, 0, width, height);
    setPalette(colors, lightness);
    process(img, fx);
    ctx.putImageData(img, 0, 0);
    const blob = await canvas.convertToBlob({ type: "image/png" });
    return blob.arrayBuffer();
  },
};

self.onmessage = async ({ data: { id, op, args } }) => {
  try {
    await ready;
    const result = await ops[op](args);
    self.postMessage({ id, result }, result instanceof ArrayBuffer ? [result] : []);
  } catch (e) {
    self.postMessage({ id, error: String(e?.message ?? e) });
  }
};

export class Cancelled extends Error {
  constructor() {
    super("cancelled");
  }
}

export class CoreWorker {
  constructor() {
    this.worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
    this.next = 0;
    this.pending = new Map();
    this.worker.onmessage = ({ data }) => {
      const p = this.pending.get(data.id);
      if (!p) return;
      this.pending.delete(data.id);
      if ("error" in data) p.reject(new Error(data.error));
      else p.resolve(data.result);
    };
    this.worker.onerror = (e) => {
      e.preventDefault();
      this.rejectAll(new Error(e.message || "image worker failed"));
    };
  }

  /** Buffers in `transfer` move to the worker without being copied. */
  call(op, args, transfer = []) {
    if (!this.worker) return Promise.reject(new Cancelled());
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, op, args }, transfer);
    });
  }

  /** Stops at once, even mid-image, and frees the worker's memory. */
  terminate() {
    this.worker?.terminate();
    this.worker = null;
    this.rejectAll(new Cancelled());
  }

  rejectAll(err) {
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }
}

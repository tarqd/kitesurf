// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Page-side wrapper for the M0 core worker: renders HTML and draws the RGBA frame.

import type {
  InitTimings,
  MemoryStats,
  RenderResult,
  WorkerRequest,
  WorkerResponse,
} from "./protocol.ts";

type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never;
type Pending = { resolve: (m: WorkerResponse) => void; reject: (e: Error) => void };

export class CoreWorkerClient {
  readonly ready: Promise<{ timings: InitTimings; memory: MemoryStats }>;
  private readonly worker: Worker;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;

  constructor(
    private readonly canvas: HTMLCanvasElement | null,
    workerUrl = "/dist/m0-worker.js",
  ) {
    this.worker = new Worker(workerUrl, { type: "module" });
    this.ready = new Promise((resolve, reject) => {
      this.worker.addEventListener("error", (e) => reject(new Error(e.message || "worker error")));
      this.worker.addEventListener("message", (ev: MessageEvent<WorkerResponse>) => {
        const msg = ev.data;
        if (msg.type === "ready") resolve({ timings: msg.timings, memory: msg.memory });
        else if (msg.type === "init-error") reject(new Error(msg.error));
        else if ("id" in msg) {
          const p = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (!p) return;
          if (msg.type === "error") p.reject(new Error(msg.error));
          else p.resolve(msg);
        }
      });
    });
    // Unhandled init failures surface through every later call.
    this.ready.catch(() => {});
  }

  private async call(req: WithoutId<WorkerRequest>): Promise<WorkerResponse> {
    await this.ready;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ ...req, id });
    });
  }

  async render(html: string, width: number, height: number): Promise<RenderResult> {
    const t0 = performance.now();
    const msg = await this.call({ type: "render", html, width, height });
    if (msg.type !== "frame") throw new Error(`unexpected ${msg.type}`);
    const roundTripMs = performance.now() - t0;
    const pixels = new Uint8ClampedArray(msg.pixels);
    if (this.canvas) {
      this.canvas.width = msg.width;
      this.canvas.height = msg.height;
      const ctx = this.canvas.getContext("2d");
      ctx?.putImageData(new ImageData(pixels, msg.width, msg.height), 0, 0);
    }
    return {
      width: msg.width,
      height: msg.height,
      timings: { ...msg.timings, roundTripMs },
      memory: msg.memory,
    };
  }

  async panic(): Promise<{ threw: boolean; message: string; terminated: boolean }> {
    const msg = await this.call({ type: "panic" });
    if (msg.type !== "panic-result") throw new Error(`unexpected ${msg.type}`);
    return { threw: msg.threw, message: msg.message, terminated: msg.terminated };
  }

  async stats(): Promise<MemoryStats> {
    const msg = await this.call({ type: "stats" });
    if (msg.type !== "stats") throw new Error(`unexpected ${msg.type}`);
    return msg.memory;
  }
}

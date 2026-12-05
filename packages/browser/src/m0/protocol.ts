// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Messages between the M0 harness page and the core worker.

export interface InitTimings {
  /** Wall time to fetch and compile the core wasm (`compileStreaming`). */
  wasmFetchCompileMs: number;
  /** `initSync` on the compiled module: instantiate and run the wasm start function. */
  instantiateMs: number;
  /** Fetch of the UA font faces, run in parallel with the wasm compile. */
  fontFetchMs: number;
  /** `register_ua_fonts` (parses the faces into the font collection). */
  fontRegisterMs: number;
  /** Fetch start to ready. */
  totalMs: number;
  wasmBytes: number;
  fontBytes: number;
}

export interface FrameTimings {
  /** Parse, style, layout and vello_cpu raster plus PNG encode, all inside core. */
  coreMs: number;
  /** PNG decode in the worker to RGBA. */
  decodeMs: number;
  /** Request posted to frame received, as the page sees it. */
  roundTripMs: number;
  pngBytes: number;
}

export interface MemoryStats {
  wasmMemoryBytes: number;
}

/** An error crossing the worker boundary; the receiver rebuilds one `Error` from it. */
export interface WireError {
  name: string;
  message: string;
  stack?: string;
}

export type WorkerRequest =
  | { type: "render"; id: number; html: string; width: number; height: number }
  | { type: "panic"; id: number }
  | { type: "stats"; id: number };

export type WorkerResponse =
  | { type: "ready"; timings: InitTimings; memory: MemoryStats }
  | { type: "init-error"; error: WireError }
  | {
      type: "frame";
      id: number;
      width: number;
      height: number;
      pixels: ArrayBuffer;
      timings: Omit<FrameTimings, "roundTripMs">;
      memory: MemoryStats;
    }
  | {
      type: "panic-result";
      id: number;
      threw: boolean;
      message: string;
      isPoisoned: boolean;
      nodeCount: number;
      terminated: boolean;
    }
  | { type: "stats"; id: number; memory: MemoryStats }
  | { type: "error"; id: number; error: WireError };

export interface RenderResult {
  width: number;
  height: number;
  timings: FrameTimings;
  memory: MemoryStats;
}

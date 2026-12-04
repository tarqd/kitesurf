// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The viewport: draws Page.screencastFrame images on a canvas and forwards canvas input as CDP.

import type { CdpClient } from "./cdp-client.ts";
import { canvasPoint, cdpButton, cdpButtons, cdpModifiers, keyParams } from "./input-map.ts";

export interface ViewerOptions {
  canvas: HTMLCanvasElement;
  client: CdpClient;
  format?: "jpeg" | "png";
}

export interface ViewerStats {
  frames: number;
  lastFrameAt: number;
}

export class Viewer {
  readonly canvas: HTMLCanvasElement;
  readonly client: CdpClient;
  readonly stats: ViewerStats = { frames: 0, lastFrameAt: 0 };
  sessionId = "";
  #frameId = "";
  #queue: Array<{ method: string; params: object }> = [];
  #draining = false;
  readonly #format: "jpeg" | "png";

  constructor(opts: ViewerOptions) {
    this.canvas = opts.canvas;
    this.client = opts.client;
    this.#format = opts.format ?? "jpeg";
  }

  /** Creates a page target, attaches, starts the screencast and wires canvas input. */
  async start(): Promise<void> {
    const { targetId } = await this.client.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await this.client.send("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    this.sessionId = sessionId;
    const { frameTree } = await this.page("Page.getFrameTree");
    this.#frameId = frameTree.frame.id;
    this.client.on("Page.screencastFrame", (params, ev) => {
      if (ev.sessionId !== this.sessionId) return;
      void this.#draw(params.data, params.sessionId);
    });
    this.#wireInput();
    await this.#startScreencast();
  }

  page(method: string, params?: object): Promise<Record<string, any>> {
    return this.client.send(method, params, this.sessionId);
  }

  async evaluate(expression: string): Promise<unknown> {
    const r = await this.page("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result?.value;
  }

  /** Markup (starts with "<") replaces the document; anything else is a URL to navigate to. */
  async load(input: string): Promise<void> {
    const text = input.trim();
    if (text.startsWith("<")) {
      await this.page("Page.setDocumentContent", { frameId: this.#frameId, html: text });
    } else {
      const r = await this.page("Page.navigate", { url: text });
      if (r.frameId) this.#frameId = r.frameId;
    }
  }

  async #startScreencast(): Promise<void> {
    await this.page("Page.startScreencast", {
      format: this.#format,
      quality: 85,
      maxWidth: this.canvas.width,
      maxHeight: this.canvas.height,
    });
  }

  async #draw(base64: string, ackId: number): Promise<void> {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/" + this.#format }));
    this.canvas.getContext("2d")!.drawImage(bitmap, 0, 0, this.canvas.width, this.canvas.height);
    bitmap.close();
    this.stats.frames++;
    this.stats.lastFrameAt = performance.now();
    // An unacknowledged frame stalls the stream once maxFramesInFlight are outstanding.
    void this.page("Page.screencastFrameAck", { sessionId: ackId });
  }

  // Input is sent one event at a time so the page sees them in order; a pending mouse move that
  // has not been sent is replaced by a newer one.
  #enqueue(method: string, params: Record<string, unknown>): void {
    const last = this.#queue[this.#queue.length - 1];
    if (
      last &&
      params.type === "mouseMoved" &&
      (last.params as Record<string, unknown>).type === "mouseMoved"
    ) {
      this.#queue[this.#queue.length - 1] = { method, params };
    } else {
      this.#queue.push({ method, params });
    }
    if (!this.#draining) void this.#drain();
  }

  async #drain(): Promise<void> {
    this.#draining = true;
    try {
      for (let next = this.#queue.shift(); next; next = this.#queue.shift()) {
        await this.page(next.method, next.params).catch(() => undefined);
      }
    } finally {
      this.#draining = false;
    }
  }

  #wireInput(): void {
    const canvas = this.canvas;
    let buttons = 0;
    const mouse = function (
      v: Viewer,
      type: string,
      e: MouseEvent | WheelEvent,
      extra: Record<string, unknown> = {},
    ): void {
      const { x, y } = canvasPoint(canvas, e.clientX, e.clientY);
      v.#enqueue("Input.dispatchMouseEvent", {
        type,
        x,
        y,
        modifiers: cdpModifiers(e),
        button: type === "mouseMoved" ? "none" : cdpButton(e.button),
        buttons: cdpButtons(buttons),
        ...extra,
      });
    };
    canvas.addEventListener("mousemove", (e) => mouse(this, "mouseMoved", e));
    canvas.addEventListener("mousedown", (e) => {
      canvas.focus();
      buttons = e.buttons;
      mouse(this, "mousePressed", e, { clickCount: e.detail || 1 });
    });
    canvas.addEventListener("mouseup", (e) => {
      buttons = e.buttons;
      mouse(this, "mouseReleased", e, { clickCount: e.detail || 1 });
    });
    canvas.addEventListener("contextmenu", (e) => e.preventDefault());
    canvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        mouse(this, "mouseWheel", e, { deltaX: e.deltaX, deltaY: e.deltaY, button: "none" });
      },
      { passive: false },
    );
    canvas.addEventListener("keydown", (e) => {
      // Let the browser handle its own shortcuts and paste, which arrives as a paste event.
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v") return;
      e.preventDefault();
      const k = keyParams(e);
      this.#enqueue("Input.dispatchKeyEvent", k.down);
      if (k.char) this.#enqueue("Input.dispatchKeyEvent", k.char);
    });
    canvas.addEventListener("keyup", (e) => {
      e.preventDefault();
      this.#enqueue("Input.dispatchKeyEvent", keyParams(e).up);
    });
    canvas.addEventListener("paste", (e) => {
      e.preventDefault();
      const text = e.clipboardData?.getData("text/plain");
      if (text) this.#enqueue("Input.insertText", { text });
    });
  }
}

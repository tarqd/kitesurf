// Copyright (c) 2026 Chris Tarquini
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The viewport: draws Page.screencastFrame images on a canvas and forwards canvas input as CDP.

import type { CdpClient } from "./cdp-client.ts";
import {
  buttonsIn,
  canvasPoint,
  cdpButtons,
  cdpModifiers,
  heldButton,
  keyParams,
  wheelPixels,
  type FrameView,
} from "./input-map.ts";

export interface ViewerOptions {
  canvas: HTMLCanvasElement;
  client: CdpClient;
  format?: "jpeg" | "png";
  /**
   * Device pixels per CSS pixel. Above 1 the canvas holds device pixels, so a host sizes its
   * `width` and `height` attributes to the CSS viewport times this, and the page renders at
   * this device pixel ratio. Defaults to 1.
   */
  pixelRatio?: number;
}

/** The largest ratio a viewer asks the engine for; larger ones cost memory for no visible gain. */
export const MAX_PIXEL_RATIO = 4;

function clampPixelRatio(ratio: number | undefined): number {
  return typeof ratio === "number" && Number.isFinite(ratio) && ratio >= 1
    ? Math.min(ratio, MAX_PIXEL_RATIO)
    : 1;
}

export interface ViewerStats {
  frames: number;
  lastFrameAt: number;
}

interface Queued {
  method: string;
  params: Record<string, any>;
}

// A second click within this time and distance of the first, on the same button, extends it.
const MULTI_CLICK_MS = 500;
const MULTI_CLICK_PX = 5;
// A touch that moves less than this is a tap; past it, the touch pans.
const TAP_SLOP_PX = 8;
// A fling's velocity comes from the last stretch of movement; one too slow just stops.
const FLING_SAMPLE_MS = 100;
const FLING_MIN_SPEED = 0.3;
const FLING_STOP_SPEED = 0.02;
const FLING_DECAY_MS = 325;

// The on-screen keyboard types into a hidden field that holds this between edits, so a
// Backspace always has something to delete and so reaches us as an input event.
const KEYBOARD_SENTINEL = "​​";
const BACKSPACE = { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 };
const ENTER = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" };
// Whether the element at a page point takes typed text (fields, text areas, contenteditable).
const editableAt = (x: number, y: number): string => `(() => {
  const el = document.elementFromPoint(${x}, ${y});
  const t = el && el.closest("input, textarea, [contenteditable]");
  if (!t) return false;
  if (t.tagName === "TEXTAREA") return !t.disabled && !t.readOnly;
  if (t.tagName !== "INPUT") return !!t.isContentEditable;
  const nonText = ["button", "submit", "reset", "checkbox", "radio", "range", "color", "file",
    "image", "hidden"];
  return !t.disabled && !t.readOnly && !nonText.includes((t.type || "text").toLowerCase());
})()`;

interface PressedKey {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  text?: string;
}

interface TouchSample {
  t: number;
  x: number;
  y: number;
}

interface ActiveTouch {
  id: number;
  start: TouchSample;
  last: TouchSample;
  panning: boolean;
  samples: TouchSample[];
}

export class Viewer {
  readonly canvas: HTMLCanvasElement;
  readonly client: CdpClient;
  readonly stats: ViewerStats = { frames: 0, lastFrameAt: 0 };
  sessionId = "";
  /** Set once the engine or the viewed target is gone; `onclose` runs then. */
  closedReason: string | undefined;
  onclose: ((reason: string) => void) | undefined;
  targetId = "";
  #frameId = "";
  #queue: Queued[] = [];
  #draining = false;
  readonly #format: "jpeg" | "png";
  #pixelRatio: number;
  // The page geometry of the latest frame, which input maps onto.
  #view: FrameView;
  // The canvas size this viewer last chose, so only an outside change restarts the screencast.
  #sized = { width: 0, height: 0 };
  #buttons = 0;
  #lastPoint = { x: 0, y: 0 };
  #click = { count: 0, at: 0, clientX: 0, clientY: 0, bit: 0 };
  #heldKeys = new Map<string, Record<string, unknown>>();
  // Key codes whose down was left to the browser (paste), so their up is too.
  readonly #browserKeys = new Set<string>();
  // After Escape, the next Tab is the browser's: the keyboard way out of the canvas.
  #escaped = false;
  #touch: ActiveTouch | undefined;
  #fling = 0;
  // A phone shows its keyboard only for a focused text field, so a tap on an editable element
  // focuses this hidden one, and what is typed into it is replayed to the page.
  #keyboard: HTMLTextAreaElement | undefined;
  #typed = KEYBOARD_SENTINEL;
  #composing = false;
  readonly #forwardedKeys = new Set<string>();
  // Whether the element under the current touch is editable, asked when the touch starts so
  // the answer is in by the time a tap ends, while focusing can still open the keyboard.
  #editableUnderTouch: boolean | undefined;
  #touchProbe = 0;
  // A tap that ended before its answer came opens the keyboard anyway; this undoes that.
  #tapAwaitingProbe = 0;
  // Where the last tap ended, until its click event decides about the keyboard.
  #tapPoint: { clientX: number; clientY: number } | undefined;

  constructor(opts: ViewerOptions) {
    this.canvas = opts.canvas;
    this.client = opts.client;
    this.#format = opts.format ?? "jpeg";
    this.#pixelRatio = clampPixelRatio(opts.pixelRatio);
    this.#view = this.#canvasView();
  }

  /** Creates a page target, attaches, starts the screencast and wires canvas input. */
  async start(): Promise<void> {
    this.client.onClose((reason) => this.#close(reason));
    const { targetId } = await this.client.send("Target.createTarget", { url: "about:blank" });
    this.targetId = targetId;
    const { sessionId } = await this.client.send("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    this.sessionId = sessionId;
    this.client.on("Target.detachedFromTarget", (params) => {
      if (params.sessionId === this.sessionId) this.#close("target detached");
    });
    this.client.on("Target.targetDestroyed", (params) => {
      if (params.targetId === this.targetId) this.#close("target destroyed");
    });
    await this.client.send("Target.setDiscoverTargets", { discover: true }).catch(() => undefined);
    const { frameTree } = await this.page("Page.getFrameTree");
    this.#frameId = frameTree.frame.id;
    this.client.on("Page.screencastFrame", (params, ev) => {
      if (ev.sessionId !== this.sessionId) return;
      void this.#draw(params.data, params.sessionId, params.metadata);
    });
    this.#wireInput();
    this.#watchSize();
    await this.#applySize();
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

  /**
   * Focuses the hidden field the on-screen keyboard types into, from a user gesture or a phone
   * shows no keyboard. The field sits at the point given, which the browser keeps in view.
   */
  showKeyboard(clientX?: number, clientY?: number): void {
    const field = this.#keyboardField();
    const box = this.canvas.getBoundingClientRect();
    field.style.left = `${clientX ?? box.left + box.width / 2}px`;
    field.style.top = `${clientY ?? box.top + box.height / 2}px`;
    this.#resetKeyboard();
    field.focus();
  }

  /** Puts the on-screen keyboard away, leaving keyboard focus on the canvas. */
  hideKeyboard(): void {
    if (this.#keyboard && document.activeElement === this.#keyboard) this.canvas.focus();
  }

  #keyboardField(): HTMLTextAreaElement {
    if (this.#keyboard) return this.#keyboard;
    const field = document.createElement("textarea");
    // No suggestions or corrections: the field never holds the page's text, so they could only
    // be wrong. 16px keeps iOS from zooming in on focus.
    for (const [name, value] of Object.entries({
      autocapitalize: "off",
      autocomplete: "off",
      autocorrect: "off",
      spellcheck: "false",
      tabindex: "-1",
      "aria-label": "Typing into the page",
    })) {
      field.setAttribute(name, value);
    }
    Object.assign(field.style, {
      position: "fixed",
      width: "1px",
      height: "1px",
      padding: "0",
      border: "0",
      margin: "0",
      opacity: "0",
      resize: "none",
      overflow: "hidden",
      fontSize: "16px",
      pointerEvents: "none",
      caretColor: "transparent",
    });
    field.addEventListener("compositionstart", () => {
      this.#composing = true;
    });
    field.addEventListener("compositionend", () => {
      this.#composing = false;
      this.#syncKeyboard();
    });
    field.addEventListener("input", () => this.#syncKeyboard());
    field.addEventListener("blur", () => {
      this.#composing = false;
      for (const code of this.#forwardedKeys) this.#heldKeys.delete(code);
      this.#forwardedKeys.clear();
    });
    // Text, Backspace and Enter arrive as edits to the field. Other keys from a hardware
    // keyboard (arrows, Tab, Escape, shortcuts) go to the page as they are.
    field.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229 || e.key === "Unidentified") return;
      const chord = e.ctrlKey || e.metaKey;
      if (chord && e.key.toLowerCase() === "v") return;
      if (e.key === "Backspace" || e.key === "Enter") return;
      if (!chord && [...e.key].length === 1) return;
      e.preventDefault();
      const k = keyParams(e);
      this.#forwardedKeys.add(e.code);
      this.#heldKeys.set(e.code, k.up);
      this.#enqueue("Input.dispatchKeyEvent", k.down);
      if (k.char) this.#enqueue("Input.dispatchKeyEvent", k.char);
    });
    field.addEventListener("keyup", (e) => {
      if (!this.#forwardedKeys.delete(e.code)) return;
      e.preventDefault();
      this.#heldKeys.delete(e.code);
      this.#enqueue("Input.dispatchKeyEvent", keyParams(e).up);
    });
    field.addEventListener("paste", (e) => {
      e.preventDefault();
      const text = e.clipboardData?.getData("text/plain");
      if (text) this.#enqueue("Input.insertText", { text });
    });
    // A keyboard that shrinks the viewport can cover the field being typed into.
    window.visualViewport?.addEventListener("resize", () => {
      if (document.activeElement !== field) return;
      setTimeout(() => {
        this.evaluate(`document.activeElement?.scrollIntoView?.({ block: "nearest" })`).catch(
          () => undefined,
        );
      }, 300);
    });
    document.body.append(field);
    this.#keyboard = field;
    return field;
  }

  #resetKeyboard(): void {
    const field = this.#keyboardField();
    field.value = KEYBOARD_SENTINEL;
    field.setSelectionRange(KEYBOARD_SENTINEL.length, KEYBOARD_SENTINEL.length);
    this.#typed = KEYBOARD_SENTINEL;
  }

  // Replays the change since the last sync: Backspaces for what was removed, then the new
  // text, with line breaks as Enter. This covers plain typing, autocomplete and composition.
  #syncKeyboard(): void {
    const field = this.#keyboard;
    if (!field) return;
    const value = field.value;
    const before = this.#typed;
    let same = 0;
    while (same < value.length && same < before.length && value[same] === before[same]) same++;
    // Never split a surrogate pair.
    if (same > 0 && /[\uD800-\uDBFF]/.test(before[same - 1]!)) same--;
    for (const _removed of before.slice(same)) this.#pressKey(BACKSPACE);
    value
      .slice(same)
      .split("\n")
      .forEach((text, line) => {
        if (line > 0) this.#pressKey(ENTER);
        if (text) this.#enqueue("Input.insertText", { text });
      });
    this.#typed = value;
    // Mid-composition the IME owns the field; afterwards it goes back to its resting state.
    if (!this.#composing && value !== KEYBOARD_SENTINEL) this.#resetKeyboard();
  }

  #pressKey({ text, ...key }: PressedKey): void {
    const base = { ...key, modifiers: 0 };
    this.#enqueue("Input.dispatchKeyEvent", { ...base, type: "rawKeyDown" });
    if (text) {
      this.#enqueue("Input.dispatchKeyEvent", {
        ...base,
        type: "char",
        text,
        unmodifiedText: text,
      });
    }
    this.#enqueue("Input.dispatchKeyEvent", { ...base, type: "keyUp" });
  }

  /** Markup (starts with "<") replaces the document; anything else is a URL to navigate to. */
  async load(input: string): Promise<void> {
    const text = input.trim();
    if (text.startsWith("<")) {
      await this.page("Page.setDocumentContent", { frameId: this.#frameId, html: text });
    } else {
      const r = await this.page("Page.navigate", { url: text });
      if (r.errorText) throw new Error(r.errorText);
      if (r.frameId) this.#frameId = r.frameId;
    }
  }

  /** Sets the viewport in CSS pixels and restarts the screencast at it. */
  async resize(width: number, height: number): Promise<void> {
    this.canvas.width = Math.round(width * this.#pixelRatio);
    this.canvas.height = Math.round(height * this.#pixelRatio);
    await this.#applySize();
  }

  /** The device pixels per CSS pixel the page renders at. */
  get pixelRatio(): number {
    return this.#pixelRatio;
  }

  /**
   * Renders at another pixel ratio, as when the window moves to a screen of a different density.
   * The viewport keeps its CSS size; the canvas and the screencast follow.
   */
  async setPixelRatio(ratio: number): Promise<void> {
    const next = clampPixelRatio(ratio);
    if (next === this.#pixelRatio) return;
    const { width, height } = this.#cssSize();
    this.#pixelRatio = next;
    await this.resize(width, height);
  }

  /** The viewport in CSS pixels: what the page lays out in, whatever the canvas resolution. */
  #cssSize(): { width: number; height: number } {
    return {
      width: Math.max(1, Math.round(this.canvas.width / this.#pixelRatio)),
      height: Math.max(1, Math.round(this.canvas.height / this.#pixelRatio)),
    };
  }

  #close(reason: string): void {
    if (this.closedReason !== undefined) return;
    this.closedReason = reason;
    this.#queue.length = 0;
    this.onclose?.(reason);
  }

  #canvasView(): FrameView {
    const { width, height } = this.#cssSize();
    return { width, height, offsetTop: 0, scale: 1 };
  }

  // A script or the page changing the canvas size is a viewport change: tell the engine.
  #watchSize(): void {
    new MutationObserver(() => {
      const { width, height } = this.canvas;
      if (width !== this.#sized.width || height !== this.#sized.height) {
        void this.#applySize().catch(() => undefined);
      }
    }).observe(this.canvas, { attributes: true, attributeFilter: ["width", "height"] });
  }

  async #applySize(): Promise<void> {
    this.#sized = { width: this.canvas.width, height: this.canvas.height };
    this.#view = this.#canvasView();
    const { width, height } = this.#view;
    await this.page("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: this.#pixelRatio,
      mobile: false,
    });
    await this.page("Page.stopScreencast").catch(() => undefined);
    await this.page("Page.startScreencast", {
      format: this.#format,
      quality: 85,
      maxWidth: width,
      maxHeight: height,
    });
  }

  async #draw(base64: string, ackId: number, meta?: Record<string, number>): Promise<void> {
    try {
      if (this.closedReason !== undefined) return;
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/" + this.#format }));
      try {
        // The frame says what viewport it shows; follow it, so input maps to what is drawn.
        const css = this.#cssSize();
        const width = meta?.deviceWidth || css.width;
        const height = meta?.deviceHeight || css.height;
        const pixelWidth = Math.round(width * this.#pixelRatio);
        const pixelHeight = Math.round(height * this.#pixelRatio);
        if (pixelWidth !== this.canvas.width || pixelHeight !== this.canvas.height) {
          this.#sized = { width: pixelWidth, height: pixelHeight };
          this.canvas.width = pixelWidth;
          this.canvas.height = pixelHeight;
        }
        this.#view = {
          width,
          height,
          offsetTop: meta?.offsetTop ?? 0,
          scale: meta?.pageScaleFactor || 1,
        };
        this.canvas.getContext("2d")!.drawImage(bitmap, 0, 0, pixelWidth, pixelHeight);
      } finally {
        bitmap.close();
      }
      this.stats.frames++;
      this.stats.lastFrameAt = performance.now();
    } catch (e) {
      console.warn("kitesurf viewer: frame dropped", e);
    } finally {
      // An unacknowledged frame stalls the stream once maxFramesInFlight are outstanding.
      this.page("Page.screencastFrameAck", { sessionId: ackId }).catch(() => undefined);
    }
  }

  // Input is sent one event at a time so the page sees them in order. A queued mouse move is
  // replaced by a newer one, and consecutive queued wheel deltas on one modifier set add up.
  #enqueue(method: string, params: Record<string, any>): void {
    if (this.closedReason !== undefined) return;
    const last = this.#queue[this.#queue.length - 1];
    if (last && params.type === "mouseMoved" && last.params.type === "mouseMoved") {
      this.#queue[this.#queue.length - 1] = { method, params };
    } else if (
      last &&
      params.type === "mouseWheel" &&
      last.params.type === "mouseWheel" &&
      last.params.modifiers === params.modifiers
    ) {
      params.deltaX += last.params.deltaX;
      params.deltaY += last.params.deltaY;
      this.#queue[this.#queue.length - 1] = { method, params };
    } else {
      this.#queue.push({ method, params });
    }
    if (!this.#draining) void this.#drain();
  }

  async #drain(): Promise<void> {
    this.#draining = true;
    try {
      for (
        let next = this.#queue.shift();
        next && this.closedReason === undefined;
        next = this.#queue.shift()
      ) {
        await this.page(next.method, next.params).catch(() => undefined);
      }
    } finally {
      this.#draining = false;
    }
  }

  #mouse(type: string, e: MouseEvent, buttons: number, extra: Record<string, unknown>): void {
    const { x, y } = canvasPoint(this.canvas, e.clientX, e.clientY, this.#view);
    this.#lastPoint = { x, y };
    this.#enqueue("Input.dispatchMouseEvent", {
      type,
      x,
      y,
      modifiers: cdpModifiers(e),
      button: "none",
      buttons: cdpButtons(buttons),
      ...extra,
    });
  }

  // Presses and releases buttons until the held set is the event's own `buttons`, so a chorded
  // button or a release the canvas never saw is still delivered, in order.
  #syncButtons(e: PointerEvent): boolean {
    const before = this.#buttons;
    const after = e.buttons;
    this.#buttons = after;
    let changed = false;
    for (const { bit, name } of buttonsIn(after & ~before)) {
      const sameClick =
        this.#click.bit === bit &&
        e.timeStamp - this.#click.at < MULTI_CLICK_MS &&
        Math.hypot(e.clientX - this.#click.clientX, e.clientY - this.#click.clientY) <=
          MULTI_CLICK_PX;
      this.#click = {
        count: sameClick ? this.#click.count + 1 : 1,
        at: e.timeStamp,
        clientX: e.clientX,
        clientY: e.clientY,
        bit,
      };
      this.#mouse("mousePressed", e, before | bit, { button: name, clickCount: this.#click.count });
      changed = true;
    }
    for (const { bit, name } of buttonsIn(before & ~after)) {
      this.#mouse("mouseReleased", e, after, {
        button: name,
        clickCount: this.#click.bit === bit ? this.#click.count : 1,
      });
      changed = true;
    }
    return changed;
  }

  // A release the canvas never saw (capture lost, window blurred) ends the drag where it was.
  #releaseAll(): void {
    for (const { bit, name } of buttonsIn(this.#buttons)) {
      this.#buttons &= ~bit;
      this.#enqueue("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        ...this.#lastPoint,
        modifiers: 0,
        button: name,
        buttons: cdpButtons(this.#buttons),
        clickCount: this.#click.bit === bit ? this.#click.count : 1,
      });
    }
  }

  #releaseKeys(): void {
    for (const up of this.#heldKeys.values()) this.#enqueue("Input.dispatchKeyEvent", up);
    this.#heldKeys.clear();
    this.#browserKeys.clear();
  }

  // Touch acts as on a phone: a drag scrolls the page under the finger as wheel deltas, a fling
  // keeps scrolling while it decays, and a touch that barely moved is a left click. Only the
  // first finger counts; the canvas sets touch-action none, so the browser never takes over.
  #touchDown(e: PointerEvent): void {
    if (this.#touch) return;
    cancelAnimationFrame(this.#fling);
    const at = { t: e.timeStamp, x: e.clientX, y: e.clientY };
    this.#touch = { id: e.pointerId, start: at, last: at, panning: false, samples: [at] };
    const { x, y } = canvasPoint(this.canvas, e.clientX, e.clientY, this.#view);
    const probe = ++this.#touchProbe;
    this.#editableUnderTouch = undefined;
    const settle = (editable: unknown): void => {
      if (probe !== this.#touchProbe) return;
      this.#editableUnderTouch = editable === true;
      if (this.#tapAwaitingProbe === probe && editable !== true) this.hideKeyboard();
      this.#tapAwaitingProbe = 0;
    };
    // A page between documents cannot answer; take that as nothing to type into.
    this.evaluate(editableAt(x, y)).then(settle, () => settle(false));
  }

  #touchMove(e: PointerEvent): void {
    const touch = this.#touch;
    if (!touch || e.pointerId !== touch.id) return;
    const { start, last } = touch;
    if (!touch.panning && Math.hypot(e.clientX - start.x, e.clientY - start.y) < TAP_SLOP_PX) {
      return;
    }
    touch.panning = true;
    this.#touchScroll(start, last.x, last.y, e.clientX, e.clientY);
    touch.last = { t: e.timeStamp, x: e.clientX, y: e.clientY };
    touch.samples.push(touch.last);
    while (touch.samples.length > 2 && e.timeStamp - touch.samples[0]!.t > FLING_SAMPLE_MS) {
      touch.samples.shift();
    }
  }

  #touchUp(e: PointerEvent): void {
    const touch = this.#touch;
    if (!touch || e.pointerId !== touch.id) return;
    this.#touch = undefined;
    if (!touch.panning) {
      this.#tapPoint = { clientX: e.clientX, clientY: e.clientY };
      const { x, y } = canvasPoint(this.canvas, e.clientX, e.clientY, this.#view);
      this.#lastPoint = { x, y };
      const base = { x, y, modifiers: 0, clickCount: 1 };
      this.#enqueue("Input.dispatchMouseEvent", {
        ...base,
        type: "mouseMoved",
        button: "none",
        buttons: 0,
      });
      this.#enqueue("Input.dispatchMouseEvent", {
        ...base,
        type: "mousePressed",
        button: "left",
        buttons: 1,
      });
      this.#enqueue("Input.dispatchMouseEvent", {
        ...base,
        type: "mouseReleased",
        button: "left",
        buttons: 0,
      });
      return;
    }
    const first = touch.samples[0]!;
    const dt = e.timeStamp - first.t;
    if (dt <= 0 || e.timeStamp - touch.last.t > FLING_SAMPLE_MS) return;
    // Velocity in client px per ms, then a frame-rate independent exponential decay.
    let vx = (e.clientX - first.x) / dt;
    let vy = (e.clientY - first.y) / dt;
    if (Math.hypot(vx, vy) < FLING_MIN_SPEED) return;
    let x = e.clientX;
    let y = e.clientY;
    let prev = performance.now();
    const step = (now: number): void => {
      const elapsed = Math.min(now - prev, 50);
      prev = now;
      const decay = Math.exp(-elapsed / FLING_DECAY_MS);
      vx *= decay;
      vy *= decay;
      if (Math.hypot(vx, vy) < FLING_STOP_SPEED || this.closedReason !== undefined) return;
      this.#touchScroll(touch.start, x, y, x + vx * elapsed, y + vy * elapsed);
      x += vx * elapsed;
      y += vy * elapsed;
      this.#fling = requestAnimationFrame(step);
    };
    this.#fling = requestAnimationFrame(step);
  }

  // A finger moving from (fromX, fromY) to (toX, toY) scrolls the content with it: the wheel
  // delta is the opposite movement, in page pixels, at the point where the touch began.
  #touchScroll(
    origin: { x: number; y: number },
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
  ): void {
    const from = canvasPoint(this.canvas, fromX, fromY, this.#view);
    const to = canvasPoint(this.canvas, toX, toY, this.#view);
    const at = canvasPoint(this.canvas, origin.x, origin.y, this.#view);
    this.#enqueue("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: at.x,
      y: at.y,
      modifiers: 0,
      button: "none",
      buttons: 0,
      deltaX: from.x - to.x,
      deltaY: from.y - to.y,
    });
  }

  #wireInput(): void {
    const canvas = this.canvas;
    canvas.style.touchAction = "none";
    canvas.addEventListener("pointerdown", (e) => {
      // A touch keeps the on-screen keyboard up; its tap decides whether to put it away.
      if (e.pointerType !== "touch" || document.activeElement !== this.#keyboard) canvas.focus();
      if (e.pointerType === "touch") {
        // No emulated mousedown afterwards: it would focus the canvas over the keyboard field.
        e.preventDefault();
        this.#touchDown(e);
        return;
      }
      // Buttons other than left and right autoscroll or navigate the viewer's own page.
      if (e.button !== 0 && e.button !== 2) e.preventDefault();
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        // The pointer is already gone; the release path still runs.
      }
      this.#syncButtons(e);
    });
    // The tap's click is the last event of a tap and one every mobile browser lets open the
    // keyboard; iOS ignores a focus from pointerup, and the field it focused then stays mute.
    canvas.addEventListener("click", () => {
      const tap = this.#tapPoint;
      this.#tapPoint = undefined;
      if (!tap) return;
      if (this.#editableUnderTouch === false) this.hideKeyboard();
      else this.showKeyboard(tap.clientX, tap.clientY);
      if (this.#editableUnderTouch === undefined) this.#tapAwaitingProbe = this.#touchProbe;
    });
    canvas.addEventListener("pointermove", (e) => {
      if (e.pointerType === "touch") return this.#touchMove(e);
      if (this.#syncButtons(e)) return;
      this.#mouse("mouseMoved", e, e.buttons, { button: heldButton(e.buttons) });
    });
    canvas.addEventListener("pointerup", (e) => {
      if (e.pointerType === "touch") return this.#touchUp(e);
      if (e.button !== 0 && e.button !== 2) e.preventDefault();
      this.#syncButtons(e);
    });
    canvas.addEventListener("pointercancel", (e) => {
      if (e.pointerType === "touch") {
        if (this.#touch?.id === e.pointerId) this.#touch = undefined;
        return;
      }
      this.#releaseAll();
    });
    canvas.addEventListener("lostpointercapture", () => this.#releaseAll());
    // Compatibility mouse events carry the back and forward buttons' default actions.
    canvas.addEventListener("mouseup", (e) => {
      if (e.button !== 0 && e.button !== 2) e.preventDefault();
    });
    window.addEventListener("blur", () => {
      this.#releaseAll();
      this.#releaseKeys();
    });
    canvas.addEventListener("blur", () => this.#releaseKeys());
    canvas.addEventListener("contextmenu", (e) => e.preventDefault());
    canvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const page = this.#view.height;
        this.#mouse("mouseWheel", e, e.buttons, {
          deltaX: wheelPixels(e.deltaX, e.deltaMode, this.#view.width),
          deltaY: wheelPixels(e.deltaY, e.deltaMode, page),
        });
      },
      { passive: false },
    );
    // The page gets every key, Tab included, so a canvas can be a form. Escape then Tab, and
    // Ctrl, Alt or Meta with Tab, belong to the browser, so the keyboard can leave the canvas.
    canvas.addEventListener("keydown", (e) => {
      const escaped = this.#escaped;
      if (!["Shift", "Control", "Alt", "Meta"].includes(e.key)) this.#escaped = e.key === "Escape";
      const paste =
        ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v") ||
        (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && e.key === "Insert");
      const tabOut = e.key === "Tab" && (escaped || e.ctrlKey || e.altKey || e.metaKey);
      // Paste arrives as a paste event, so the browser keeps the chord and the page gets text.
      if (paste || tabOut) {
        this.#browserKeys.add(e.code);
        return;
      }
      e.preventDefault();
      const k = keyParams(e);
      this.#heldKeys.set(e.code, k.up);
      this.#enqueue("Input.dispatchKeyEvent", k.down);
      if (k.char) this.#enqueue("Input.dispatchKeyEvent", k.char);
    });
    canvas.addEventListener("keyup", (e) => {
      if (this.#browserKeys.delete(e.code)) return;
      e.preventDefault();
      this.#heldKeys.delete(e.code);
      this.#enqueue("Input.dispatchKeyEvent", keyParams(e).up);
    });
    canvas.addEventListener("paste", (e) => {
      e.preventDefault();
      const text = e.clipboardData?.getData("text/plain");
      if (text) this.#enqueue("Input.insertText", { text });
    });
  }
}

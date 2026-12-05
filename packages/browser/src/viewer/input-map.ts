// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Maps DOM mouse and keyboard events on the viewport canvas to CDP Input parameters.

// DOM `buttons` bits, which are also CDP's `buttons` bits.
const BUTTON_BITS = [
  [1, "left"],
  [4, "middle"],
  [2, "right"],
  [8, "back"],
  [16, "forward"],
] as const;

/** Each pressed button in a DOM `buttons` mask: its bit and CDP name. */
export function buttonsIn(mask: number): Array<{ bit: number; name: string }> {
  return BUTTON_BITS.filter(([bit]) => mask & bit).map(([bit, name]) => ({ bit, name }));
}

/** The CDP button name for the first button held in the mask. */
export function heldButton(mask: number): string {
  return buttonsIn(mask)[0]?.name ?? "none";
}

/** CDP modifier bits: Alt 1, Ctrl 2, Meta 4, Shift 8. */
export function cdpModifiers(e: {
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}): number {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

/** DOM `buttons` bitmask to CDP's (the same bits for left, right and middle). */
export function cdpButtons(buttons: number): number {
  return buttons & 0x1f;
}

/** The geometry of the last frame: the viewport it shows, in CSS pixels, and the page scale. */
export interface FrameView {
  width: number;
  height: number;
  offsetTop: number;
  scale: number;
}

/**
 * CSS pixel in the page for a client point. The content box (not the border box, which the 1 px
 * border inflates) maps onto the frame's device size, less the top offset, over the page scale.
 */
export function canvasPoint(
  canvas: HTMLCanvasElement,
  clientX: number,
  clientY: number,
  view: FrameView = { width: canvas.width, height: canvas.height, offsetTop: 0, scale: 1 },
): { x: number; y: number } {
  const rect = canvas.getBoundingClientRect();
  const x = clientX - rect.left - canvas.clientLeft;
  const y = clientY - rect.top - canvas.clientTop;
  const scale = view.scale > 0 ? view.scale : 1;
  return {
    x: (x * view.width) / (canvas.clientWidth || 1) / scale,
    y: ((y * view.height) / (canvas.clientHeight || 1) - view.offsetTop) / scale,
  };
}

/** Pixels for a wheel delta: lines are 40 px, pages are the viewport height. */
export function wheelPixels(delta: number, deltaMode: number, pageSize: number): number {
  return deltaMode === 1 ? delta * 40 : deltaMode === 2 ? delta * pageSize : delta;
}

export interface KeyParams {
  down: Record<string, unknown>;
  char?: Record<string, unknown>;
  up: Record<string, unknown>;
}

/** The CDP key events for one DOM key press, in Chrome's order: rawKeyDown, char, keyUp. */
export function keyParams(e: KeyboardEvent): KeyParams {
  const modifiers = cdpModifiers(e);
  const base = {
    key: e.key,
    code: e.code,
    windowsVirtualKeyCode: e.keyCode,
    modifiers,
    location: e.location,
  };
  // Ctrl or Meta chords enter no text, but AltGr reports as Ctrl+Alt and does. Code-point
  // length, so a character of two UTF-16 units still counts. Enter enters a line break.
  const shortcut = e.metaKey || (e.ctrlKey && !e.altKey);
  const text = shortcut ? "" : e.key === "Enter" ? "\r" : [...e.key].length === 1 ? e.key : "";
  return {
    down: { ...base, type: "rawKeyDown", autoRepeat: e.repeat },
    char: text ? { ...base, type: "char", text, unmodifiedText: text } : undefined,
    up: { ...base, type: "keyUp" },
  };
}

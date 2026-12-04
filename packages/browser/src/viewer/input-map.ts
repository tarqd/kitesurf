// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Maps DOM mouse and keyboard events on the viewport canvas to CDP Input parameters.

const BUTTONS = ["left", "middle", "right", "back", "forward"] as const;

export function cdpButton(button: number): string {
  return BUTTONS[button] ?? "none";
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

/** CSS pixel in the viewport for a client point on a canvas of any displayed size. */
export function canvasPoint(
  canvas: HTMLCanvasElement,
  clientX: number,
  clientY: number,
): { x: number; y: number } {
  const rect = canvas.getBoundingClientRect();
  return {
    x: ((clientX - rect.left) * canvas.width) / rect.width,
    y: ((clientY - rect.top) * canvas.height) / rect.height,
  };
}

export interface KeyParams {
  down: Record<string, unknown>;
  char?: Record<string, unknown>;
  up: Record<string, unknown>;
}

/** The CDP key events for one DOM key press, as Chrome's own sequence: keyDown, char, keyUp. */
export function keyParams(e: KeyboardEvent): KeyParams {
  const modifiers = cdpModifiers(e);
  const base = {
    key: e.key,
    code: e.code,
    windowsVirtualKeyCode: e.keyCode,
    modifiers,
    location: e.location,
  };
  // Ctrl or Meta chords do not enter text; Enter enters a line break.
  const text =
    e.ctrlKey || e.metaKey ? "" : e.key === "Enter" ? "\r" : e.key.length === 1 ? e.key : "";
  return {
    down: { ...base, type: text ? "keyDown" : "rawKeyDown", autoRepeat: e.repeat },
    char: text ? { ...base, type: "char", text, unmodifiedText: text } : undefined,
    up: { ...base, type: "keyUp" },
  };
}

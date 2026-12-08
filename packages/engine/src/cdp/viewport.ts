// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Clamps viewport dimensions to the engine's side and pixel limits.

export const DEFAULT_VIEWPORT_WIDTH = 1280;
export const DEFAULT_VIEWPORT_HEIGHT = 720;
export const MAX_SIDE = 2560;
export const MAX_PIXELS = 2560 * 1440;
export const MIN_DIM = 16;
// The largest ratio the rasterizer accepts. Captures that exceed the screenshot raster limits at
// this ratio, such as a 2560x1440 viewport at 8, are rejected by those limits.
export const MAX_DEVICE_SCALE_FACTOR = 8;

// Chrome rejects a negative ratio and reads 0 (or an absent value) as no override. A larger
// ratio is clamped here so `devicePixelRatio` and the pixels the renderer produces agree.
export function normalizeDeviceScaleFactor(value: unknown): number {
  if (value === undefined || value === null) return 1;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error("Invalid parameters: deviceScaleFactor must be a non-negative number");
  }
  return value === 0 ? 1 : Math.min(value, MAX_DEVICE_SCALE_FACTOR);
}

export function clampSide(n: number): number {
  if (!Number.isFinite(n)) return MIN_DIM;
  return Math.max(MIN_DIM, Math.min(MAX_SIDE, Math.floor(n)));
}

export function clampViewport(w: number, h: number): { width: number; height: number } {
  let width = clampSide(w);
  let height = clampSide(h);
  const px = width * height;
  if (px > MAX_PIXELS) {
    const scale = Math.sqrt(MAX_PIXELS / px);
    width = Math.max(MIN_DIM, Math.floor(width * scale));
    height = Math.max(MIN_DIM, Math.floor(height * scale));
  }
  return { width, height };
}

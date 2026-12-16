// Keep each side within the texture size requested from WebGPU. File formats
// and individual operations also enforce their own decoded-byte budgets.
export const MAX_SIDE = 8192;
export const MAX_PIXELS = 48_000_000;
export const documentLimits = { maxSide: MAX_SIDE, maxPixels: MAX_PIXELS };
export const sizeLimit = `${MAX_SIDE} pixels per side and ${MAX_PIXELS / 1e6} megapixels`;

export function fitsDocument(w: number, h: number) {
  return Number.isInteger(w) && Number.isInteger(h) && w >= 1 && h >= 1 && w <= MAX_SIDE && h <= MAX_SIDE && w * h <= MAX_PIXELS;
}

export function documentScale(w: number, h: number) {
  return Math.min(MAX_SIDE / w, MAX_SIDE / h, Math.sqrt(MAX_PIXELS / (w * h)));
}

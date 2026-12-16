import type { Editor } from '../../editor';
import type { Adjustment } from '../../imaging/adjust';
import type { IRect, RGBA8 } from '../../imaging/types';
import { readColor, readRGBA, TILE, writeRect, type TileGrid } from '../../model/tiles';
import { applyToLayer } from '../pixels';
import { adjustInWorker, adjustNativeInWorker } from './worker-client';

/** Process a tile row at a time, except for Clarity & Dehaze, which needs
 * neighboring rows. Only transfer fresh reads, never a history tile. */
export async function adjustedGrid(e: Editor, grid: TileGrid, area: IRect, adj: Adjustment, cover?: Uint8Array) {
  const { doc, assets } = e;
  const linear = doc.bitsPerChannel === 32 && (!doc.iccProfile || doc.iccUntaggedProfile);
  let result = grid;
  for (let row = 0; row < area.height;) {
    const y = area.y + row;
    const boundary = (Math.floor((y - grid.y) / TILE) + 1) * TILE + grid.y;
    const height = adj.kind === 'clarity-dehaze' ? area.height : Math.min(boundary - y, area.height - row);
    const rect = { ...area, y, height };
    const mask = cover?.slice(row * area.width, (row + height) * area.width);
    row += height;
    if (mask && !mask.some(Boolean)) continue;
    const { data } = readColor(assets.tiles, grid, rect);
    if (data instanceof Uint8ClampedArray) throw new Error('Expected high-depth color samples.');
    const ctx = { x: area.x, y, docWidth: doc.width, docHeight: doc.height, linear };
    const out = await adjustNativeInWorker({ width: area.width, height, data }, adj, ctx, mask);
    result = writeRect(assets.tiles, result, area.x, y, out);
  }
  return result;
}

export function adjustLayer(e: Editor, label: string, adjustment: Adjustment | ((image: RGBA8, rect: IRect) => Adjustment)) {
  return applyToLayer(
    e, label,
    (src, rect) => adjustInWorker(src, typeof adjustment === 'function' ? adjustment(src, rect) : adjustment,
      { x: rect.x, y: rect.y, docWidth: e.doc.width, docHeight: e.doc.height }),
    (grid, area, cover) => {
      const adj = typeof adjustment === 'function' ? adjustment(readRGBA(e.assets.tiles, grid, area), area) : adjustment;
      return adjustedGrid(e, grid, area, adj, cover);
    },
  );
}

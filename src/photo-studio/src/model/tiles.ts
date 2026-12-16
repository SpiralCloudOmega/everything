import { pixelBuffer, sampleDepth, samplesAtDepth, type ColorData, type ColorDepth, type ColorPixels, type IRect, type Mask8, type RGBA8 } from '../imaging/types';
import { validateRaster } from './raster';

// Destructive pixel editing stores layer content (and selections/channels) as a
// sparse grid of immutable 256 px tiles. History snapshots share tile IDs, so
// an edit only allocates the tiles it touches and undo is a reference swap.
export const TILE = 256;
export type TileGrid = {
  channels: 1 | 4;
  // Omitted for byte grids, including all masks and older projects.
  depth?: 16 | 32;
  // Document position of local tile space. Moving a layer changes only this.
  x: number;
  y: number;
  // "tx,ty" → tile ID. Absent tiles are transparent (RGBA) or unselected (mask).
  tiles: Record<string, string>;
  // Tight content bounds in local space, maintained by writers; null when empty.
  bounds: IRect | null;
  // Value of absent mask tiles. A reveal-all layer mask or Select All stores no
  // tiles at all; only edited regions cost memory. RGBA grids are always 0.
  fill?: number;
};
export type TileData = ColorData;
export const byteToolMessage = 'This tool needs 8-bit pixels. Use Image > Mode > 8 Bits/Channel to convert a copy first.';
export const tileKey = (tx: number, ty: number) => `${tx},${ty}`;
export function parseKey(key: string): [number, number] {
  const i = key.indexOf(',');
  return [Number(key.slice(0, i)), Number(key.slice(i + 1))];
}
export const emptyGrid = (channels: 1 | 4 = 4, x = 0, y = 0, depth: ColorDepth = 8): TileGrid => ({
  channels,
  ...(channels === 4 && depth !== 8 ? { depth } : {}),
  x,
  y,
  tiles: {},
  bounds: null,
});

/** Tile pixel storage. Committed tiles are never mutated; live strokes write
 * into fresh tiles and bump their version so caches can re-upload them. */
export class TileStore {
  private data = new Map<string, TileData>();
  private previews = new WeakMap<TileData, Uint8ClampedArray>();
  private hiddenColor = new WeakMap<TileData, boolean>();
  private versions = new Map<string, number>();
  private counter = 0;
  samples(id: string) {
    const d = this.data.get(id);
    if (!d) throw new Error('Missing pixel tile.');
    return d;
  }
  /** Byte view for thumbnails, sampling tools and masks. Native edits use samples(). */
  get(id: string): Uint8ClampedArray {
    const d = this.samples(id);
    if (d instanceof Uint8ClampedArray) return d;
    let preview = this.previews.get(d);
    if (!preview) {
      preview = samplesAtDepth(d, 8);
      this.previews.set(d, preview);
    }
    return preview;
  }
  has(id: string) {
    return this.data.has(id);
  }
  /** Compositing onto transparency clears RGB under zero alpha. A direct
   * texture copy is equivalent only when there is no such hidden color. */
  hasHiddenColor(id: string) {
    const d = this.samples(id);
    const cached = this.hiddenColor.get(d);
    if (cached !== undefined) return cached;
    for (let i = 0; i < d.length; i += 4)
      if (!d[i + 3] && (d[i] || d[i + 1] || d[i + 2])) {
        this.hiddenColor.set(d, true);
        return true;
      }
    this.hiddenColor.set(d, false);
    return false;
  }
  add(data: TileData, id = `t${(this.counter++).toString(36)}${Math.random().toString(36).slice(2, 8)}`) {
    if (this.data.has(id)) throw new Error('Duplicate pixel tile identifier.');
    this.data.set(id, data);
    return id;
  }
  version(id: string) {
    return this.versions.get(id) ?? 0;
  }
  touch(id: string) {
    const samples = this.samples(id);
    this.previews.delete(samples);
    this.hiddenColor.delete(samples);
    this.versions.set(id, this.version(id) + 1);
  }
  delete(id: string) {
    this.data.delete(id);
    this.versions.delete(id);
  }
  // Tiles in use outside any document (a stroke being painted): cleanup keeps them.
  private holders = new Set<() => Iterable<string>>();
  /** Keep the tiles `ids` lists through `retain` until the returned function is called. */
  hold(ids: () => Iterable<string>) {
    this.holders.add(ids);
    return () => void this.holders.delete(ids);
  }
  // Drop tiles no snapshot refers to any more.
  retain(keep: Set<string>) {
    const held = new Set<string>();
    for (const ids of this.holders) for (const id of ids()) held.add(id);
    for (const id of [...this.data.keys()]) if (!keep.has(id) && !held.has(id)) this.delete(id);
  }
  get size() {
    return this.data.size;
  }
  get bytes() {
    let total = 0;
    for (const d of this.data.values()) total += d.byteLength;
    return total;
  }
  clear() {
    this.data.clear();
    this.versions.clear();
  }
}

export function tileBytes(channels: 1 | 4, depth: ColorDepth = 8) {
  return TILE * TILE * channels * (depth / 8);
}
function tileEmpty(d: TileData, fill = 0) {
  for (let i = 0; i < d.length; i++) if (d[i] !== fill) return false;
  return true;
}
// Coverage lives in the alpha sample for RGBA tiles and the only byte for masks.
// Each row is scanned from both ends and stops at the first covered pixel, so
// opaque tiles cost two reads per row instead of a full scan.
function tileContentBounds(d: TileData, channels: 1 | 4): IRect | null {
  let x0 = TILE,
    y0 = TILE,
    x1 = -1,
    y1 = -1;
  const a = channels - 1;
  for (let y = 0; y < TILE; y++) {
    const row = y * TILE * channels + a;
    let first = 0;
    while (first < TILE && !d[row + first * channels]) first++;
    if (first === TILE) continue;
    if (first < x0) x0 = first;
    if (y < y0) y0 = y;
    y1 = y;
    // Only pixels right of the widest row so far can extend the bounds.
    for (let x = TILE - 1; x > x1 && x >= first; x--)
      if (d[row + x * channels]) {
        x1 = x;
        break;
      }
  }
  return x1 < 0 ? null : { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
}
export function unionRect(a: IRect | null, b: IRect | null): IRect | null {
  if (!a) return b;
  if (!b) return a;
  const x = Math.min(a.x, b.x),
    y = Math.min(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  };
}
export function intersectRect(a: IRect, b: IRect): IRect | null {
  const x = Math.max(a.x, b.x),
    y = Math.max(a.y, b.y);
  const r = Math.min(a.x + a.width, b.x + b.width),
    btm = Math.min(a.y + a.height, b.y + b.height);
  return r > x && btm > y ? { x, y, width: r - x, height: btm - y } : null;
}
/** Recompute tight bounds from all tiles (local space). */
export function computeBounds(store: TileStore, grid: TileGrid): IRect | null {
  // A filled mask covers everything; callers clip it to the canvas.
  if (grid.fill) return { x: -1e7, y: -1e7, width: 2e7, height: 2e7 };
  let bounds: IRect | null = null;
  for (const [key, id] of Object.entries(grid.tiles)) {
    const r = tileContentBounds(store.samples(id), grid.channels);
    if (!r) continue;
    const [tx, ty] = parseKey(key);
    bounds = unionRect(bounds, { x: r.x + tx * TILE, y: r.y + ty * TILE, width: r.width, height: r.height });
  }
  return bounds;
}
/** Document-space content bounds. */
export function gridDocBounds(grid: TileGrid): IRect | null {
  const b = grid.bounds;
  return b ? { x: b.x + grid.x, y: b.y + grid.y, width: b.width, height: b.height } : null;
}

/** Read a document-space rectangle. Pixels outside the grid are zero. */
export function readRect(store: TileStore, grid: TileGrid, rect: IRect): RGBA8 | Mask8 {
  const c = grid.channels,
    { width, height } = rect;
  const out = c === 4 ? new Uint8ClampedArray(width * height * 4) : new Uint8Array(width * height);
  if (c === 1 && grid.fill) out.fill(grid.fill);
  copyRect(store, grid, rect, out);
  return { width, height, data: out } as RGBA8 | Mask8;
}
/** Read straight RGBA without clipping HDR or quantizing to display bytes. */
export function readColor(store: TileStore, grid: TileGrid, rect: IRect): ColorPixels {
  if (grid.channels !== 4) throw new Error('Expected a color tile grid.');
  const { width, height } = rect;
  const data = pixelBuffer(width * height * 4, grid.depth);
  copyRect(store, grid, rect, data);
  return { width, height, data };
}
function copyRect(store: TileStore, grid: TileGrid, rect: IRect, out: TileData | Uint8Array) {
  const c = grid.channels, { width, height } = rect;
  const lx = rect.x - grid.x,
    ly = rect.y - grid.y;
  const tx0 = Math.floor(lx / TILE),
    ty0 = Math.floor(ly / TILE),
    tx1 = Math.floor((lx + width - 1) / TILE),
    ty1 = Math.floor((ly + height - 1) / TILE);
  for (let ty = ty0; ty <= ty1; ty++)
    for (let tx = tx0; tx <= tx1; tx++) {
      const id = grid.tiles[tileKey(tx, ty)];
      if (!id) continue;
      const d = out.BYTES_PER_ELEMENT === 1 ? store.get(id) : store.samples(id);
      const sx0 = Math.max(lx, tx * TILE),
        sy0 = Math.max(ly, ty * TILE),
        sx1 = Math.min(lx + width, (tx + 1) * TILE),
        sy1 = Math.min(ly + height, (ty + 1) * TILE);
      const span = (sx1 - sx0) * c;
      for (let y = sy0; y < sy1; y++) {
        const from = ((y - ty * TILE) * TILE + (sx0 - tx * TILE)) * c;
        out.set(d.subarray(from, from + span), ((y - ly) * width + (sx0 - lx)) * c);
      }
    }
}
/** Whether any pixel of a color grid in a document-space rectangle has
 * alpha, read in place (no copy) and stopping at the first one. */
export function anyVisible(store: TileStore, grid: TileGrid, rect: IRect): boolean {
  if (grid.channels !== 4) throw new Error('Expected a color tile grid.');
  const lx = rect.x - grid.x,
    ly = rect.y - grid.y;
  const tx0 = Math.floor(lx / TILE),
    ty0 = Math.floor(ly / TILE),
    tx1 = Math.floor((lx + rect.width - 1) / TILE),
    ty1 = Math.floor((ly + rect.height - 1) / TILE);
  for (let ty = ty0; ty <= ty1; ty++)
    for (let tx = tx0; tx <= tx1; tx++) {
      const id = grid.tiles[tileKey(tx, ty)];
      if (!id) continue;
      const d = store.samples(id);
      const sx0 = Math.max(lx, tx * TILE) - tx * TILE,
        sy0 = Math.max(ly, ty * TILE) - ty * TILE,
        sx1 = Math.min(lx + rect.width, (tx + 1) * TILE) - tx * TILE,
        sy1 = Math.min(ly + rect.height, (ty + 1) * TILE) - ty * TILE;
      for (let y = sy0; y < sy1; y++)
        for (let i = (y * TILE + sx0) * 4 + 3, end = (y * TILE + sx1) * 4; i < end; i += 4) if (d[i]) return true;
    }
  return false;
}
export function readRGBA(store: TileStore, grid: TileGrid, rect: IRect): RGBA8 {
  if (grid.channels !== 4) throw new Error('Expected a color tile grid.');
  return readRect(store, grid, rect) as RGBA8;
}
export function readMask(store: TileStore, grid: TileGrid, rect: IRect): Mask8 {
  if (grid.channels !== 1) throw new Error('Expected a mask tile grid.');
  return readRect(store, grid, rect) as Mask8;
}

/** Return a new grid with a document-space rectangle replaced by `src`.
 * Touched tiles are copied (never mutated) and empty tiles are dropped.
 * Tiles the write leaves as they were stay shared, so rewriting a whole
 * layer to change a few pixels costs memory only for the tiles that change. */
export function writeRect(
  store: TileStore,
  grid: TileGrid,
  x: number,
  y: number,
  src: { width: number; height: number; data: ArrayLike<number> & { subarray(a: number, b: number): ArrayLike<number> } },
): TileGrid {
  const c = grid.channels,
    { width, height } = src;
  if (!width || !height) return grid;
  // Byte grids also accept numeric work buffers in 0..255. Deep grids must
  // never accept a byte preview in place of their original samples.
  if (grid.depth && sampleDepth(src.data) !== grid.depth) throw new Error(byteToolMessage);
  const next: TileGrid = { ...grid, tiles: { ...grid.tiles } };
  const lx = x - grid.x,
    ly = y - grid.y;
  const tx0 = Math.floor(lx / TILE),
    ty0 = Math.floor(ly / TILE),
    tx1 = Math.floor((lx + width - 1) / TILE),
    ty1 = Math.floor((ly + height - 1) / TILE);
  let boundsDirty = false;
  for (let ty = ty0; ty <= ty1; ty++)
    for (let tx = tx0; tx <= tx1; tx++) {
      const key = tileKey(tx, ty),
        old = grid.tiles[key];
      const sx0 = Math.max(lx, tx * TILE),
        sy0 = Math.max(ly, ty * TILE),
        sx1 = Math.min(lx + width, (tx + 1) * TILE),
        sy1 = Math.min(ly + height, (ty + 1) * TILE);
      const base = old ? store.samples(old) : undefined;
      if (writesNothing(src.data, width, lx, ly, sx0, sy0, sx1, sy1, c, tx, ty, base, c === 1 ? (grid.fill ?? 0) : 0)) continue;
      const d = base ? base.slice() : pixelBuffer(TILE * TILE * c, grid.depth);
      if (!old && c === 1 && grid.fill) d.fill(grid.fill);
      for (let yy = sy0; yy < sy1; yy++) {
        const from = ((yy - ly) * width + (sx0 - lx)) * c;
        d.set(src.data.subarray(from, from + (sx1 - sx0) * c) as ArrayLike<number>, ((yy - ty * TILE) * TILE + (sx0 - tx * TILE)) * c);
      }
      if (tileEmpty(d, c === 1 ? (grid.fill ?? 0) : 0)) delete next.tiles[key];
      else next.tiles[key] = store.add(d);
      boundsDirty = true;
    }
  if (boundsDirty) next.bounds = computeBounds(store, next);
  return next;
}

// True when writing the source span into a tile would not change it: the
// tile holds the same values, or it is absent and the values are its fill.
// Byte data is compared four bytes at a time when both sides are aligned.
const words = (a: ArrayLike<number>) =>
  (a instanceof Uint8Array || a instanceof Uint8ClampedArray) && a.byteOffset % 4 === 0
    ? new Uint32Array(a.buffer, a.byteOffset, a.byteLength >> 2)
    : undefined;
function writesNothing(
  data: ArrayLike<number>,
  width: number,
  lx: number,
  ly: number,
  sx0: number,
  sy0: number,
  sx1: number,
  sy1: number,
  c: number,
  tx: number,
  ty: number,
  tile: TileData | undefined,
  fill: number,
) {
  const span = (sx1 - sx0) * c;
  const wide = c === 4 && (!tile || tile.byteOffset % 4 === 0) ? words(data) : undefined;
  const tileWords = wide && tile ? new Uint32Array(tile.buffer, tile.byteOffset, tile.byteLength >> 2) : undefined;
  for (let yy = sy0; yy < sy1; yy++) {
    const from = ((yy - ly) * width + (sx0 - lx)) * c;
    const to = ((yy - ty * TILE) * TILE + (sx0 - tx * TILE)) * c;
    if (wide) {
      const f = from >> 2, n = span >> 2;
      if (tileWords) {
        const t = to >> 2;
        for (let k = 0; k < n; k++) if (wide[f + k] !== tileWords[t + k]) return false;
      } else for (let k = 0; k < n; k++) if (wide[f + k] !== 0) return false;
    } else if (tile) {
      for (let k = 0; k < span; k++) if (data[from + k] !== tile[to + k]) return false;
    } else for (let k = 0; k < span; k++) if (data[from + k] !== fill) return false;
  }
  return true;
}

/** Build a grid (aligned with the document tile grid) from a buffer placed at a document position. */
export function gridFromImage(store: TileStore, img: ColorPixels | Mask8, x = 0, y = 0): TileGrid {
  const channels = img.data.length === img.width * img.height ? 1 : 4;
  return writeRect(store, emptyGrid(channels, 0, 0, sampleDepth(img.data)), x, y, img);
}
/** Older high-depth projects may still contain byte layers. Promote only the
 * target of an edit, leaving the original tiles for undo. */
export function promoteGrid(store: TileStore, grid: TileGrid, depth: 16 | 32): TileGrid {
  if (grid.depth === depth) return grid;
  if (grid.channels !== 4 || grid.depth) throw new Error('Cannot promote this tile grid.');
  const tiles: Record<string, string> = {};
  for (const [key, id] of Object.entries(grid.tiles)) tiles[key] = store.add(samplesAtDepth(store.samples(id), depth));
  return { ...grid, tiles, depth };
}
/** A mask grid with a constant value over a rectangle (Select All, rect marquee). */
export const allMask = (value = 255): TileGrid => ({ ...emptyGrid(1), fill: value, bounds: value ? { x: -1e7, y: -1e7, width: 2e7, height: 2e7 } : null });
export function filledMask(store: TileStore, rect: IRect, value = 255): TileGrid {
  const m = new Uint8Array(rect.width * rect.height).fill(value);
  return writeRect(store, emptyGrid(1), rect.x, rect.y, { width: rect.width, height: rect.height, data: m });
}
/** All tile IDs referenced by a grid. */
export function gridTileIds(grid: TileGrid | undefined | null, into = new Set<string>()) {
  if (grid) for (const id of Object.values(grid.tiles)) into.add(id);
  return into;
}

// Tile packs and shared projects both use little-endian samples. The four
// formats (mask, RGBA8, RGBA16, RGBA32F) have distinct payload lengths.
const littleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
function swapSamples(bytes: Uint8Array, stride: number) {
  for (let i = 0; i < bytes.length; i += stride) bytes.subarray(i, i + stride).reverse();
}
export function tilePayload(data: TileData): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (littleEndian || data.BYTES_PER_ELEMENT === 1) {
    return bytes.buffer instanceof ArrayBuffer ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : bytes.slice();
  }
  const copy = bytes.slice();
  swapSamples(copy, data.BYTES_PER_ELEMENT);
  return copy;
}
export function decodeTile(buffer: ArrayBuffer): TileData {
  const n = buffer.byteLength;
  if (n === tileBytes(1) || n === tileBytes(4)) return new Uint8ClampedArray(buffer);
  if (n !== tileBytes(4, 16) && n !== tileBytes(4, 32)) throw new Error('Invalid pixel tile length.');
  const data = n === tileBytes(4, 16) ? new Uint16Array(buffer) : new Float32Array(buffer);
  if (!littleEndian) swapSamples(new Uint8Array(buffer), data.BYTES_PER_ELEMENT);
  validateRaster({ width: TILE, height: TILE, data });
  return data;
}

// Keep v1 byte grids compatible. A v2 color grid declares the sample depth.
export const tilePackMimeType = 'application/x-photo-studio-tiles';
export async function packGrid(store: TileStore, grid: TileGrid): Promise<Blob> {
  const keys = Object.keys(grid.tiles);
  const size = tileBytes(grid.channels, grid.depth);
  const header = new TextEncoder().encode(
    JSON.stringify({ v: grid.depth ? 2 : 1, channels: grid.channels, depth: grid.depth, x: grid.x, y: grid.y, fill: grid.fill ?? 0, keys }),
  );
  const prefix = new Uint8Array(4);
  new DataView(prefix.buffer).setUint32(0, header.length, true);
  const parts = keys.map((key) => {
    const data = store.samples(grid.tiles[key]);
    if (data.byteLength !== size) throw new Error('Pixel depth does not match the tile grid.');
    return tilePayload(data);
  });
  return new Blob([await deflateBytes(new Blob([prefix, header, ...parts]))], { type: tilePackMimeType });
}
// The browser's own zlib is several times faster than pako and works off the
// main thread, so saving (and recovery copies) no longer freezes the editor.
async function deflateBytes(raw: Blob): Promise<Blob | Uint8Array<ArrayBuffer>> {
  if (typeof CompressionStream !== 'function') return (await import('pako')).deflate(new Uint8Array(await raw.arrayBuffer()), { level: 3 }) as Uint8Array<ArrayBuffer>;
  return new Response(raw.stream().pipeThrough(new CompressionStream('deflate'))).blob();
}
type PackHeader = Pick<TileGrid, 'channels' | 'depth' | 'x' | 'y' | 'fill'> & { v: number; keys: string[] };
function packHeader(bytes: Uint8Array): PackHeader {
  const h = JSON.parse(new TextDecoder().decode(bytes)) as PackHeader;
  if (!h || (h.channels !== 1 && h.channels !== 4) || !Array.isArray(h.keys) ||
      !(h.v === 1 && h.depth === undefined || h.v === 2 && h.channels === 4 && (h.depth === 16 || h.depth === 32)))
    throw new Error('Invalid pixel tile pack.');
  if (h.keys.some((k) => typeof k !== 'string' || !/^-?\d+,-?\d+$/.test(k))) throw new Error('Invalid pixel tile key.');
  return h;
}
// Inflate into one tile at a time. Never allocate a full-size second copy of
// a high-depth layer, or inflate past the number of tiles in the header.
export async function unpackGrid(store: TileStore, blob: Blob): Promise<TileGrid> {
  const { Inflate } = await import('pako');
  const inflator = new Inflate();
  const tiles: TileData[] = [];
  let header: PackHeader | undefined;
  let block = new Uint8Array(4), used = 0, size = 0;
  const bad = () => new Error('Invalid pixel tile pack length.');
  inflator.onData = (chunk: Uint8Array) => {
    for (let i = 0; i < chunk.length;) {
      if (header && tiles.length === header.keys.length) throw bad();
      const n = Math.min(chunk.length - i, block.length - used);
      block.set(chunk.subarray(i, i + n), used);
      i += n;
      used += n;
      if (used < block.length) continue;
      if (!size) {
        size = new DataView(block.buffer).getUint32(0, true);
        if (!size || size > 16 * 1024 * 1024) throw bad();
      } else if (!header) {
        header = packHeader(block);
        size = tileBytes(header.channels, header.depth);
      } else {
        tiles.push(decodeTile(block.buffer));
      }
      used = 0;
      if (!header || tiles.length < header.keys.length) block = new Uint8Array(size);
    }
  };
  inflator.push(new Uint8Array(await blob.arrayBuffer()), true);
  if (inflator.err || !(inflator as unknown as { ended: boolean }).ended) throw new Error('Invalid pixel tile pack.');
  if (!header || tiles.length !== header.keys.length || used) throw bad();
  const grid = emptyGrid(header.channels, header.x, header.y, header.depth);
  const fill = header.fill ?? 0;
  if (header.channels === 1 && Number.isInteger(fill) && fill > 0 && fill <= 255) grid.fill = fill;
  header.keys.forEach((k, i) => { grid.tiles[k] = store.add(tiles[i]); });
  grid.bounds = computeBounds(store, grid);
  return grid;
}

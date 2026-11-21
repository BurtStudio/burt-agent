/**
 * Minimal PNG codec for the UI preview comparison: decodes 8/16-bit non-interlaced PNGs
 * (gray, RGB, palette, gray+alpha, RGBA) to RGBA and encodes RGBA. No dependencies.
 */
import { deflateSync, inflateSync } from "node:zlib";

export interface Rgba { width: number; height: number; data: Uint8Array }

const SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_PIXELS = 40_000_000;

export function isPng(buf: Buffer): boolean { return buf.length > 8 && buf.subarray(0, 8).equals(SIG); }

export function decodePng(buf: Buffer): Rgba {
  if (!isPng(buf)) throw new Error("Not a PNG file");
  let off = 8;
  let width = 0, height = 0, depth = 0, type = 0, interlace = 0;
  let palette: Buffer | null = null, trns: Buffer | null = null;
  const idat: Buffer[] = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const kind = buf.toString("latin1", off + 4, off + 8);
    const body = buf.subarray(off + 8, off + 8 + len);
    off += 12 + len;
    if (kind === "IHDR") { width = body.readUInt32BE(0); height = body.readUInt32BE(4); depth = body[8]; type = body[9]; interlace = body[12]; }
    else if (kind === "PLTE") palette = body;
    else if (kind === "tRNS") trns = body;
    else if (kind === "IDAT") idat.push(body);
    else if (kind === "IEND") break;
  }
  if (!width || !height || width * height > MAX_PIXELS) throw new Error("Unsupported PNG size");
  if (interlace) throw new Error("Interlaced PNGs are not supported; re-export the image without interlacing");
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type as 0 | 2 | 3 | 4 | 6];
  if (!channels || ![1, 2, 4, 8, 16].includes(depth) || (depth < 8 && type !== 0 && type !== 3)) throw new Error(`Unsupported PNG format (type ${type}, ${depth}-bit)`);
  const bpp = Math.max(1, (channels * depth) >> 3);
  const stride = Math.ceil((width * channels * depth) / 8);
  const raw = inflateSync(Buffer.concat(idat));
  const out = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  let cur = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
      let v = line[i];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      cur[i] = v & 255;
    }
    const sample = (i: number): number => {
      if (depth === 8) return cur[i];
      if (depth === 16) return cur[i * 2];
      const bit = i * depth, byte = cur[bit >> 3], shift = 8 - depth - (bit & 7);
      const v = (byte >> shift) & ((1 << depth) - 1);
      return type === 3 ? v : Math.round((v * 255) / ((1 << depth) - 1));
    };
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (type === 6) { out[o] = sample(x * 4); out[o + 1] = sample(x * 4 + 1); out[o + 2] = sample(x * 4 + 2); out[o + 3] = sample(x * 4 + 3); }
      else if (type === 2) { out[o] = sample(x * 3); out[o + 1] = sample(x * 3 + 1); out[o + 2] = sample(x * 3 + 2); out[o + 3] = 255; }
      else if (type === 0) { const g = sample(x); out[o] = out[o + 1] = out[o + 2] = g; out[o + 3] = 255; }
      else if (type === 4) { const g = sample(x * 2); out[o] = out[o + 1] = out[o + 2] = g; out[o + 3] = sample(x * 2 + 1); }
      else { const idx = sample(x); if (!palette || idx * 3 + 2 >= palette.length) throw new Error("Bad PNG palette"); out[o] = palette[idx * 3]; out[o + 1] = palette[idx * 3 + 1]; out[o + 2] = palette[idx * 3 + 2]; out[o + 3] = trns && idx < trns.length ? trns[idx] : 255; }
    }
    [prev, cur] = [cur, prev];
  }
  return { width, height, data: out };
}

const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(b: Buffer): number { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(kind: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8); head.writeUInt32BE(body.length, 0); head.write(kind, 4, "latin1");
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, crc]);
}

export function encodePng(img: Rgba): Buffer {
  const { width, height, data } = img;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) { raw[y * (width * 4 + 1)] = 0; Buffer.from(data.buffer, data.byteOffset + y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([SIG, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 6 })), chunk("IEND", Buffer.alloc(0))]);
}

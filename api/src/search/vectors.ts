/**
 * The bundled table vector index: one 384-d float16 bge-small vector per queryable table.
 * File layout (little-endian): "SCV1" | u32 header length | header JSON | padding to 4 bytes | float16[count * dim].
 * Header: { model, revision, dim, count, pids[], built_at, source_build_id, text }.
 */
import { existsSync } from "node:fs";
import { readMaybeGz } from "./gz.ts";

export interface VectorHeader {
  model: string; revision: string; dim: number; count: number; pids: string[];
  built_at?: string; source_build_id?: string; text?: string;
}

const MAGIC = "SCV1";

export function f32ToF16(v: number): number {
  const f = new Float32Array(1); const u = new Uint32Array(f.buffer);
  f[0] = v;
  const x = u[0];
  const sign = (x >>> 16) & 0x8000;
  let exp = ((x >>> 23) & 0xff) - 127 + 15;
  let mant = x & 0x7fffff;
  if (exp <= 0) {
    if (exp < -10) return sign;
    mant = (mant | 0x800000) >>> (1 - exp);
    return sign | ((mant + 0x1000) >>> 13);
  }
  if (exp >= 31) return sign | 0x7c00;
  const h = sign | (exp << 10) | (mant >>> 13);
  return (mant & 0x1000) ? h + 1 : h; // round half up on the dropped bits
}

const F16 = (() => {
  const t = new Float32Array(65536);
  for (let h = 0; h < 65536; h++) {
    const s = h & 0x8000 ? -1 : 1;
    const e = (h >>> 10) & 0x1f;
    const m = h & 0x3ff;
    t[h] = e === 0 ? s * m * 2 ** -24 : e === 31 ? (m ? NaN : s * Infinity) : s * (1 + m / 1024) * 2 ** (e - 15);
  }
  return t;
})();

export function encodeVectorIndex(header: VectorHeader, vecs: Float32Array[]): Buffer {
  const json = Buffer.from(JSON.stringify(header), "utf8");
  const pre = 8 + json.length;
  const pad = (4 - (pre % 4)) % 4;
  const buf = Buffer.alloc(pre + pad + header.count * header.dim * 2);
  buf.write(MAGIC, 0, "ascii");
  buf.writeUInt32LE(json.length, 4);
  json.copy(buf, 8);
  let off = pre + pad;
  for (const v of vecs) for (let i = 0; i < header.dim; i++) { buf.writeUInt16LE(f32ToF16(v[i]), off); off += 2; }
  return buf;
}

export class VectorIndex {
  readonly header: VectorHeader;
  readonly matrix: Float32Array;
  readonly pos: Map<string, number>;

  constructor(header: VectorHeader, matrix: Float32Array) {
    this.header = header; this.matrix = matrix;
    this.pos = new Map(header.pids.map((p, i) => [p, i]));
  }

  static decode(buf: Buffer): VectorIndex {
    if (buf.toString("ascii", 0, 4) !== MAGIC) throw new Error("not a StatCan vector index");
    const n = buf.readUInt32LE(4);
    const header = JSON.parse(buf.toString("utf8", 8, 8 + n)) as VectorHeader;
    const pre = 8 + n;
    const off = pre + ((4 - (pre % 4)) % 4);
    const total = header.count * header.dim;
    if (buf.length < off + total * 2) throw new Error("vector index is truncated");
    const m = new Float32Array(total);
    for (let i = 0; i < total; i++) m[i] = F16[buf.readUInt16LE(off + i * 2)];
    return new VectorIndex(header, m);
  }

  static load(path: string): VectorIndex | undefined {
    if (!existsSync(path)) return undefined;
    return VectorIndex.decode(readMaybeGz(path));
  }

  /** Cosine top-k (rows are normalized at build time). Optionally restricted to an allowed PID set. */
  search(q: Float32Array, k = 100, allow?: (pid: string) => boolean): { pid: string; score: number }[] {
    const { dim, count, pids } = this.header;
    const scores = new Float32Array(count);
    const m = this.matrix;
    for (let r = 0; r < count; r++) {
      let s = 0;
      const o = r * dim;
      for (let i = 0; i < dim; i++) s += m[o + i] * q[i];
      scores[r] = s;
    }
    const idx: number[] = [];
    for (let r = 0; r < count; r++) if (!allow || allow(pids[r])) idx.push(r);
    idx.sort((a, b) => scores[b] - scores[a]);
    return idx.slice(0, k).map((r) => ({ pid: pids[r], score: scores[r] }));
  }
}

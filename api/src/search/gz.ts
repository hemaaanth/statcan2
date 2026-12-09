/**
 * Search files may be gzip files (the bundled data/ref/search-*.gz) or plain files (an update.py generation).
 * A file is read as gzip when its name ends in .gz or it starts with the gzip magic bytes (1f 8b).
 * gunzipSync checks the gzip CRC and length, so a truncated or corrupt .gz throws here; every caller catches it.
 */
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

export function isGzip(path: string, b: Buffer): boolean {
  return path.endsWith(".gz") || (b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b);
}

/** File bytes, gunzipped when the file is gzip. Throws on a missing file or a corrupt gzip. */
export function readMaybeGz(path: string): Buffer {
  const b = readFileSync(path);
  return isGzip(path, b) ? gunzipSync(b) : b;
}

/** File text (utf8), gunzipped when the file is gzip. */
export function readTextMaybeGz(path: string): string {
  return readMaybeGz(path).toString("utf8");
}

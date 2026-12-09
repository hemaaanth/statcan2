/**
 * Build data/ref/table-vectors-bge-small.f16: one bge-small-en-v1.5 (int8 ONNX) vector per queryable table.
 * Note: the bundled data/ref file is now the enriched vectors of one update.py generation (see api/README.md), so pass
 * --out elsewhere unless you mean to replace it; the default --out overwrites it with base-text vectors.
 *
 * Usage (from repo root):
 *   STATCAN_EMBED_MODEL_DIR=/path/to/bge-small-en-v1.5 node tools/build_table_vectors.ts --tables <dir-of-tables-json> [--out data/ref/table-vectors-bge-small.f16]
 *   STATCAN_EMBED_MODEL_DIR=... node tools/build_table_vectors.ts --db <build dir> --normalized <dir> --code-sets <file>   (production DuckDB build)
 *
 * Document text = `${title}. ${meta}. ${members[:2500]}`, where meta = subjects, surveys, dimension names, CANSIM id
 * and table number. Same model files as the Dockerfile fetch (Qdrant/bge-small-en-v1.5-onnx-Q, pinned revision).
 * Deterministic: tables are sorted by PID, batches are fixed, rows are L2-normalized before float16 encoding.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Embedder, EMBED_DIM, normalize } from "../api/src/search/embed.ts";
import { encodeVectorIndex, VectorIndex } from "../api/src/search/vectors.ts";
import { toTableDoc, type TableDoc } from "../api/src/search/backend.ts";
import { tableNumberOf } from "../api/src/search/bm25.ts";

export const MODEL_ID = "Qdrant/bge-small-en-v1.5-onnx-Q";
export const MODEL_REVISION = "aa8f8b060edb00e03bfdd08813a2949946c8ba55";

export function docText(d: TableDoc): string {
  const meta = [d.subjects.join(" "), d.surveys.join(" "), d.search_dimensions.replaceAll(" | ", " "), d.cansim_id ?? "", tableNumberOf(d.pid)]
    .filter(Boolean).join(" ");
  return `${d.search_title || d.title}. ${meta}. ${d.search_members.slice(0, 2500)}`;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function loadDocs(): Promise<{ docs: TableDoc[]; buildId: string }> {
  const tablesDir = arg("--tables");
  if (tablesDir) {
    const docs: TableDoc[] = [];
    let buildId = "";
    for (const f of readdirSync(tablesDir).filter((x) => x.endsWith(".json")).sort()) {
      const j = JSON.parse(readFileSync(join(tablesDir, f), "utf8"));
      if (!j?.cube || j.cube.queryable === false) continue;
      buildId ||= j.build_id ?? "";
      docs.push(toTableDoc(j.cube));
    }
    return { docs, buildId };
  }
  const dbDir = arg("--db");
  if (dbDir) {
    const { Db } = await import("../api/src/db.ts");
    const normalized = arg("--normalized"), codeSets = arg("--code-sets");
    if (!normalized || !codeSets) throw new Error("--db also needs --normalized <dir> and --code-sets <file>");
    const db = await Db.open(resolve(dbDir), resolve(normalized), resolve(codeSets));
    const { dbBackend } = await import("../api/src/search/backend.ts");
    const b = dbBackend(db);
    return { docs: await b.tables(), buildId: b.buildId };
  }
  throw new Error("pass --tables <dir> or --db <build dir>");
}

async function main() {
  const out = resolve(arg("--out") ?? "data/ref/table-vectors-bge-small.f16");
  const embedder = await Embedder.load();
  if (!embedder) throw new Error("bge-small model not found; set STATCAN_EMBED_MODEL_DIR");
  const { docs, buildId } = await loadDocs();
  docs.sort((a, b) => a.pid.localeCompare(b.pid));
  const t0 = performance.now();
  const vecs: Float32Array[] = [];
  const BATCH = 32;
  for (let i = 0; i < docs.length; i += BATCH) {
    const batch = docs.slice(i, i + BATCH).map(docText);
    for (const v of await embedder.embed(batch, 512)) vecs.push(normalize(v));
    if ((i / BATCH) % 20 === 0) process.stderr.write(`\r${Math.min(i + BATCH, docs.length)}/${docs.length} ${((performance.now() - t0) / 1000).toFixed(0)}s`);
  }
  process.stderr.write("\n");
  const buf = encodeVectorIndex({
    model: MODEL_ID, revision: MODEL_REVISION, dim: EMBED_DIM, count: docs.length, pids: docs.map((d) => d.pid),
    built_at: new Date().toISOString().slice(0, 10), source_build_id: buildId,
    text: "title. subjects surveys dimensions cansim table_number. members[:2500]; CLS pooling, L2-normalized, float16",
  }, vecs);
  writeFileSync(out, buf);
  const idx = VectorIndex.decode(buf);
  console.log(JSON.stringify({ out, count: idx.header.count, bytes: buf.length, seconds: Math.round((performance.now() - t0) / 1000) }));
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("build_table_vectors.ts")) await main();

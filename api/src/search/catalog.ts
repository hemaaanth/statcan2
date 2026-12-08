/**
 * Everything derived from the table catalog, built once per build (backend.key) and shared by all queries:
 * table docs, field-weighted BM25, the gazetteer, the CANSIM map, and the bundled bge-small vector index.
 * The query embedder (onnxruntime-node) is process-wide. Missing model or index -> semantic search is skipped.
 */
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { SearchBackend, TableDoc } from "./backend.ts";
import { Bm25 } from "./bm25.ts";
import { Embedder } from "./embed.ts";
import { Gazetteer } from "./places.ts";
import { VectorIndex } from "./vectors.ts";
import { enrichDocs } from "./enrich.ts";
import { getMemberIndex, type MemberIndex } from "./memindex.ts";

export const DEFAULT_VECTOR_INDEX = join(dirname(fileURLToPath(import.meta.url)), "../../../data/ref/table-vectors-bge-small.f16");

export interface Catalog {
  key: string;
  docs: TableDoc[];
  byPid: Map<string, TableDoc>;
  bm25: Bm25;
  gazetteer: Gazetteer;
  cansim: Map<string, string>;
  vectors?: VectorIndex;
  /** U2B: non-geography member index (STATCAN_MEMBER_INDEX). */
  members?: MemberIndex;
  /** Index coverage of the live catalog: tables with a bundled vector / all tables. */
  vectorCoverage: number;
  builtMs: number;
}

const catalogs = new Map<string, Promise<Catalog>>();
let embedder: Promise<Embedder | undefined> | undefined;
let vectorFile: { path: string; index: VectorIndex | undefined } | undefined;

export function vectorIndexPath(): string {
  return process.env.STATCAN_VECTOR_INDEX || DEFAULT_VECTOR_INDEX;
}

export function getEmbedder(): Promise<Embedder | undefined> {
  if (process.env.STATCAN_LOCAL_EMBED === "0") return Promise.resolve(undefined);
  embedder ??= Embedder.load().catch(() => undefined);
  return embedder;
}

function loadVectors(): VectorIndex | undefined {
  const path = vectorIndexPath();
  if (vectorFile?.path !== path) {
    let index: VectorIndex | undefined;
    try { index = VectorIndex.load(path); } catch { index = undefined; }
    if (!index && path !== DEFAULT_VECTOR_INDEX) {
      // A bad mounted vector file: the bundled index still gives semantic search.
      console.warn(`warning: search vectors at ${path} not loaded; using the bundled index`);
      try { index = VectorIndex.load(DEFAULT_VECTOR_INDEX); } catch { index = undefined; }
    }
    vectorFile = { path, index };
  }
  return vectorFile.index;
}

export function getCatalog(backend: SearchBackend): Promise<Catalog> {
  let c = catalogs.get(backend.key);
  if (!c) {
    c = (async () => {
      const t = performance.now();
      const docs = enrichDocs(await backend.tables());
      const byPid = new Map(docs.map((d) => [d.pid, d]));
      const cansim = new Map<string, string>();
      for (const d of docs) for (const id of (d.cansim_id ?? "").split(/[;, ]+/)) if (id && !cansim.has(id)) cansim.set(id, d.pid);
      const vectors = loadVectors();
      const covered = vectors ? docs.filter((d) => vectors.pos.has(d.pid)).length : 0;
      return {
        key: backend.key, docs, byPid, bm25: new Bm25(docs), gazetteer: Gazetteer.fromTables(docs), cansim,
        vectors: covered ? vectors : undefined, members: getMemberIndex(docs), vectorCoverage: docs.length ? covered / docs.length : 0,
        builtMs: performance.now() - t,
      };
    })();
    catalogs.set(backend.key, c);
    c.catch(() => catalogs.delete(backend.key));
    if (catalogs.size > 2) catalogs.delete(catalogs.keys().next().value!);
  }
  return c;
}

/** Start loading the catalog and model in the background (server start). */
export function warmSearch(backend: SearchBackend): void {
  getCatalog(backend).catch(() => {});
  getEmbedder().then((e) => e?.query("warm up")).catch(() => {});
}

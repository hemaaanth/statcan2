/**
 * Step 0: deterministic ID router. Runs before any retrieval or LLM call.
 * Vector (v41690973) -> table + exact coordinate; table number / 8-digit PID; CANSIM id (326-0020) -> current table.
 */
import type { SearchBackend } from "./backend.ts";
import type { Catalog } from "./catalog.ts";

export type IdRoute =
  | { kind: "vector"; pid: string; vector: string; members: Record<string, number> }
  | { kind: "vector_not_found"; vector: string }
  | { kind: "table_number" | "cansim"; pid: string };

const VECTOR = /^\s*v(\d{3,12})\s*$/i;
const TABLE = /(?<![\d-])(\d{2})-?(\d{2})-?(\d{4})(?:-?\d{2})?(?![\d-])/;
const CANSIM = /(?<![\d-])(\d{3}-\d{4})(?![\d-])/;

/** Pure part (no I/O): what kind of identifier the query is, if any. */
export function parseId(q: string, cat: Pick<Catalog, "byPid" | "cansim">): IdRoute | { kind: "vector?"; vector: string } | undefined {
  const s = q.trim();
  const v = VECTOR.exec(s);
  if (v) return { kind: "vector?", vector: `v${v[1]}` };
  const t = TABLE.exec(s);
  if (t && s.length <= 24) {
    const pid = t[1] + t[2] + t[3];
    if (cat.byPid.has(pid)) return { kind: "table_number", pid };
  }
  const c = CANSIM.exec(s);
  if (c) {
    const pid = cat.cansim.get(c[1]);
    if (pid && cat.byPid.has(pid)) return { kind: "cansim", pid };
  }
  return undefined;
}

export async function routeId(q: string, cat: Catalog, backend: SearchBackend): Promise<IdRoute | undefined> {
  const p = parseId(q, cat);
  if (!p) return undefined;
  if (p.kind !== "vector?") return p;
  const hit = await backend.seriesByVector(p.vector).catch(() => undefined);
  if (hit && cat.byPid.has(hit.pid)) return { kind: "vector", pid: hit.pid, vector: p.vector, members: hit.members };
  return { kind: "vector_not_found", vector: p.vector };
}

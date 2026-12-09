/**
 * Search v2 build files (tools/search_build/update.py --live DIR). The image bundles one generation in data/ref/
 * (search-cards.jsonl.gz, search-coords.tsv.gz, search-acronyms.json, table-vectors-bge-small.f16), and the Dockerfile
 * points the env at them, so no extra mount is needed. The env can point at a newer generation instead (for example a
 * read-only mount at /search); see api/README.md. Each file may be plain or gzip (gz.ts).
 *
 * At startup (checkSearchArtifacts):
 *   1. Pin: each configured path's directory is resolved with realpathSync ONCE (so /search/current becomes
 *      /search/gen_<ts>), and the env is rewritten to the pinned paths. Every loader (cards, coord index, vectors,
 *      acronyms) then reads that one generation, even when update.py swaps `current` while the server runs.
 *   2. One generation: when the files resolve to two different gen_* directories, only the cards' generation (or the
 *      first file's) is kept; a file from another gen_* is dropped like a bad file. Files outside gen_* directories
 *      (a hand-made dev setup, or the bundled data/ref) are kept, with a warning when they mix directories.
 *   3. Check: a path must be a readable, non-empty regular file (a .gz must gunzip completely, CRC included) whose
 *      head parses (a JSONL card row with a pid and list fields that are lists of strings; a JSON object whose entries
 *      all have a non-empty string expansion; a coord index row with integer ids and a label; a vector
 *      header). A bad path is dropped from the env with a warning, so the engine falls back:
 *        no cards       -> raw catalog titles only, no card builder
 *        no coord index -> members are read from the table metadata
 *        no acronyms    -> hand-written acronyms only
 *        no vectors     -> the bundled data/ref vectors (DEFAULT_VECTOR_INDEX)
 * The loaders also catch their own errors (a bad line deeper in the file), so a bad file never breaks /plan or SSR.
 * Logs paths, sizes (on disk) and the generation name only.
 */
import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isGzip, readMaybeGz } from "./gz.ts";

export const SEARCH_ARTIFACTS = [
  ["STATCAN_ENRICH", "cards"],
  ["STATCAN_MEMBER_INDEX", "coord index"],
  ["STATCAN_ACRONYMS", "acronyms"],
  ["STATCAN_VECTOR_INDEX", "vectors"],
  ["STATCAN_CARD_ENRICH", "card builder cards"],
  ["STATCAN_CARD_COORDS", "card builder coord index"],
] as const;

export interface ArtifactStatus { env: string; what: string; path?: string; bytes?: number; missing?: boolean; problem?: string }

/** The generation a pinned path belongs to: its directory name (gen_<ts> under update.py). */
export function generationOf(path: string): string | undefined {
  try { return basename(dirname(realpathSync(path))); } catch { return undefined; }
}

/** A coord_index.tsv row: 9+ fields, a pid, integer dim_id and member_id, and a non-empty label. update.py checks the same. */
export function coordRowOk(f: string[]): boolean {
  return f.length >= 9 && f[0] !== "" && /^\d+$/.test(f[1]) && /^\d+$/.test(f[2]) && f[3].trim() !== "";
}

const OTHER_GEN = "from another generation";

/** Card list fields (enrich.ts CARD_LIST_FIELDS): when present they must be lists of strings. */
const CARD_LISTS = ["aliases", "not_for", "unit_families", "geo_levels"];

/** An acronyms.json entry is usable when its `expansion` is a non-empty string. intent.ts loads only these entries. */
export function acronymEntryOk(e: unknown): e is { expansion: string } {
  const x = (e as { expansion?: unknown } | null | undefined)?.expansion;
  return typeof x === "string" && x.trim().length > 0;
}

/** First `n` bytes of a file. */
function head(path: string, n: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const b = Buffer.alloc(n);
    return b.subarray(0, readSync(fd, b, 0, n, 0));
  } finally { closeSync(fd); }
}

/**
 * Why a file cannot be used, or undefined when it looks right. A plain file: reads at most the first 4 MB.
 * A gzip file: gunzips the whole file once (so a truncated or corrupt .gz is caught here, not by a loader), then checks
 * the same head.
 */
export function artifactProblem(env: string, path: string): string | undefined {
  let st;
  try { st = statSync(path); } catch { return "not found"; }
  if (!st.isFile()) return "not a regular file";
  if (st.size === 0) return "empty";
  let at: (n: number) => Buffer; // the first n bytes of the (gunzipped) content
  let size = st.size;
  try {
    if (isGzip(path, head(path, 2))) {
      let mem: Buffer;
      try { mem = readMaybeGz(path); } catch { return "not a valid gzip file"; }
      if (!mem.length) return "empty";
      size = mem.length;
      at = (n) => mem.subarray(0, n);
    } else at = (n) => head(path, n);
  } catch { return "not readable"; }
  try {
    if (env === "STATCAN_VECTOR_INDEX") {
      const b = at(8);
      if (b.length < 8 || b.toString("ascii", 0, 4) !== "SCV1") return "not a vector index";
      JSON.parse(at(8 + b.readUInt32LE(4)).toString("utf8", 8));
      return undefined;
    }
    const text = at(4 << 20).toString("utf8");
    if (env === "STATCAN_ACRONYMS") {
      if (size > 4 << 20) return undefined; // too big to parse here; the loader catches a bad file
      const o = JSON.parse(text);
      if (!o || typeof o !== "object" || Array.isArray(o)) return "not a JSON object";
      const bad = Object.keys(o).filter((k) => !acronymEntryOk(o[k]));
      return bad.length ? `malformed entries (no string expansion): ${bad.slice(0, 3).join(", ")}${bad.length > 3 ? ", ..." : ""}` : undefined;
    }
    const first = text.split("\n").find((l) => l.trim());
    if (!first) return "no rows";
    if (env.endsWith("ENRICH")) {
      const row = JSON.parse(first) as Record<string, unknown> | null;
      if (typeof row?.pid !== "string") return "first row has no pid";
      const wrong = CARD_LISTS.filter((k) => row[k] !== undefined && !(Array.isArray(row[k]) && (row[k] as unknown[]).every((v) => typeof v === "string")));
      return wrong.length ? `first row has malformed ${wrong.join(", ")}` : undefined;
    }
    return coordRowOk(first.split("\t")) ? undefined : "first row is not a coord index row";
  } catch (e) {
    return e instanceof SyntaxError ? "does not parse" : "not readable";
  }
}

/** Pin every configured search file to one generation, check it, and drop bad ones from `env` (fallback). */
export function checkSearchArtifacts(env: NodeJS.ProcessEnv = process.env, log: (m: string) => void = console.log): ArtifactStatus[] {
  const out: ArtifactStatus[] = [];
  const pinned = new Map<string, string>(); // directory as configured -> its real path, resolved once
  for (const [k, what] of SEARCH_ARTIFACTS) {
    const path = env[k];
    if (!path) { out.push({ env: k, what }); continue; }
    const dir = dirname(path);
    if (!pinned.has(dir)) { try { pinned.set(dir, realpathSync(dir)); } catch { pinned.set(dir, dir); } }
    const real = join(pinned.get(dir)!, basename(path));
    const problem = artifactProblem(k, real);
    if (problem) { delete env[k]; out.push({ env: k, what, path, missing: true, problem }); continue; }
    env[k] = real;
    out.push({ env: k, what, path: real, bytes: statSync(real).size });
  }
  // One generation: the cards' gen_* directory (else the first file's) wins; a file from another gen_* directory is
  // dropped. The full resolved directory is compared, so /a/gen_x and /b/gen_x are two generations.
  const genOf = (a: ArtifactStatus) => { const d = dirname(a.path!); return /^gen_/.test(basename(d)) ? d : undefined; };
  const kept = out.filter((a) => a.bytes !== undefined && genOf(a));
  const main = kept.length ? genOf(kept.find((a) => a.env === "STATCAN_ENRICH") ?? kept[0]) : undefined;
  const dropped: string[] = [];
  for (const a of kept) {
    if (genOf(a) === main) continue;
    delete env[a.env];
    dropped.push(`warning: search ${a.what} at ${a.path} (${a.env}) is from ${genOf(a)}, not ${main}; dropped (one generation only)`);
    Object.assign(a, { missing: true, bytes: undefined, problem: OTHER_GEN });
  }
  // acronyms.json next to the cards is read when STATCAN_ACRONYMS is unset: name it, so it is pinned and checked too.
  // It also replaces an acronyms file dropped for coming from another generation.
  const acr = out.find((x) => x.env === "STATCAN_ACRONYMS")!;
  if (!env.STATCAN_ACRONYMS && env.STATCAN_ENRICH && (!acr.missing || acr.problem === OTHER_GEN)) {
    const dir = dirname(env.STATCAN_ENRICH);
    const p = [join(dir, "acronyms.json"), join(dir, "search-acronyms.json")].find((q) => !artifactProblem("STATCAN_ACRONYMS", q));
    if (p) {
      env.STATCAN_ACRONYMS = p;
      Object.assign(acr, { path: p, bytes: statSync(p).size, missing: undefined, problem: undefined });
    }
  }
  const found = out.filter((a) => a.bytes !== undefined);
  const gens = [...new Set(found.map((a) => generationOf(a.path!) ?? "?"))];
  const dirs = [...new Set(found.map((a) => dirname(a.path!)))];
  const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`;
  if (found.length) log(`search build ${gens.join(" + ")}: ${found.map((a) => `${a.what} ${mb(a.bytes!)}${a.path!.endsWith(".gz") ? " gz" : ""}`).join(", ")} (${mb(found.reduce((s, a) => s + a.bytes!, 0))}) from ${dirs.join(", ")}`);
  if (gens.length > 1) log(`warning: search files come from ${gens.length} directories (${gens.join(", ")}); expected one generation`);
  for (const m of dropped) log(m);
  for (const a of out.filter((x) => x.missing && x.problem !== OTHER_GEN)) log(`warning: search ${a.what} at ${a.path} (${a.env}): ${a.problem}; falling back. Check the path (the image bundles the build in /app/data/ref).`);
  if (!found.length && !out.some((a) => a.missing)) log("search build: none configured (raw catalog titles, bundled vectors)");
  return out;
}

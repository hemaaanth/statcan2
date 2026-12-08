/**
 * Search v2 build files (tools/search_build/update.py --live DIR). In Docker they are mounted read-only at /search,
 * separate from the /data mount; see api/README.md.
 *
 * At startup (checkSearchArtifacts):
 *   1. Pin: each configured path's directory is resolved with realpathSync ONCE (so /search/current becomes
 *      /search/gen_<ts>), and the env is rewritten to the pinned paths. Every loader (cards, coord index, vectors,
 *      acronyms) then reads that one generation, even when update.py swaps `current` while the server runs.
 *   2. Check: a path must be a readable, non-empty regular file whose head parses (JSONL line, JSON object, TSV row,
 *      vector header). A bad path is dropped from the env with a warning, so the engine falls back:
 *        no cards       -> raw catalog titles only, no card builder
 *        no coord index -> members are read from the table metadata
 *        no acronyms    -> hand-written acronyms only
 *        no vectors     -> the bundled data/ref vectors (DEFAULT_VECTOR_INDEX)
 * The loaders also catch their own errors (a bad line deeper in the file), so a bad file never breaks /plan or SSR.
 * Logs paths, sizes and the generation name only.
 */
import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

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

/** First `n` bytes of a file. */
function head(path: string, n: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const b = Buffer.alloc(n);
    return b.subarray(0, readSync(fd, b, 0, n, 0));
  } finally { closeSync(fd); }
}

/** Why a file cannot be used, or undefined when it looks right. Reads at most the first 4 MB. */
export function artifactProblem(env: string, path: string): string | undefined {
  let st;
  try { st = statSync(path); } catch { return "not found"; }
  if (!st.isFile()) return "not a regular file";
  if (st.size === 0) return "empty";
  try {
    if (env === "STATCAN_VECTOR_INDEX") {
      const b = head(path, 8);
      if (b.length < 8 || b.toString("ascii", 0, 4) !== "SCV1") return "not a vector index";
      JSON.parse(head(path, 8 + b.readUInt32LE(4)).toString("utf8", 8));
      return undefined;
    }
    const text = head(path, 4 << 20).toString("utf8");
    if (env === "STATCAN_ACRONYMS") {
      if (st.size > 4 << 20) return undefined; // too big to parse here; the loader catches a bad file
      const o = JSON.parse(text);
      return o && typeof o === "object" && !Array.isArray(o) ? undefined : "not a JSON object";
    }
    const first = text.split("\n").find((l) => l.trim());
    if (!first) return "no rows";
    if (env.endsWith("ENRICH")) {
      const row = JSON.parse(first) as { pid?: unknown } | null;
      return typeof row?.pid === "string" ? undefined : "first row has no pid";
    }
    return first.split("\t").length >= 9 ? undefined : "first row is not a coord index row";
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
  // acronyms.json next to the cards is read when STATCAN_ACRONYMS is unset: name it, so it is pinned and checked too.
  if (!env.STATCAN_ACRONYMS && env.STATCAN_ENRICH && !out.find((x) => x.env === "STATCAN_ACRONYMS")!.missing) {
    const p = join(dirname(env.STATCAN_ENRICH), "acronyms.json");
    if (!artifactProblem("STATCAN_ACRONYMS", p)) {
      env.STATCAN_ACRONYMS = p;
      Object.assign(out.find((x) => x.env === "STATCAN_ACRONYMS")!, { path: p, bytes: statSync(p).size });
    }
  }
  const found = out.filter((a) => a.bytes !== undefined);
  const gens = [...new Set(found.map((a) => generationOf(a.path!) ?? "?"))];
  const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`;
  if (found.length) log(`search build ${gens.join(" + ")}: ${found.map((a) => `${a.what} ${mb(a.bytes!)}`).join(", ")} (${mb(found.reduce((s, a) => s + a.bytes!, 0))})`);
  if (gens.length > 1) log(`warning: search files come from ${gens.length} directories (${gens.join(", ")}); expected one generation`);
  for (const a of out.filter((x) => x.missing)) log(`warning: search ${a.what} at ${a.path} (${a.env}): ${a.problem}; falling back. Is the search build mounted at /search?`);
  if (!found.length && !out.some((a) => a.missing)) log("search build: none configured (raw catalog titles, bundled vectors)");
  return out;
}

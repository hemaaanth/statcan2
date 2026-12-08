/**
 * Search v2 build files (tools/search_build/update.py --live DIR). In Docker they are mounted read-only at /search,
 * separate from the /data mount; see api/README.md. At startup the server logs each file once and drops a missing
 * path from the environment, so the engine falls back instead of failing on the first search:
 *   no cards      -> raw catalog titles only, no card builder
 *   no coord index -> members are read from the table metadata
 *   no acronyms   -> hand-written acronyms only
 *   no vectors    -> the bundled data/ref vectors (DEFAULT_VECTOR_INDEX)
 * Logs paths, sizes and the generation name only.
 */
import { existsSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";

export const SEARCH_ARTIFACTS = [
  ["STATCAN_ENRICH", "cards"],
  ["STATCAN_MEMBER_INDEX", "coord index"],
  ["STATCAN_ACRONYMS", "acronyms"],
  ["STATCAN_VECTOR_INDEX", "vectors"],
  ["STATCAN_CARD_ENRICH", "card builder cards"],
  ["STATCAN_CARD_COORDS", "card builder coord index"],
] as const;

export interface ArtifactStatus { env: string; what: string; path?: string; bytes?: number; missing?: boolean }

/** The generation a path resolves to: the target of a `current` symlink in its directory, else the directory name. */
export function generationOf(path: string): string | undefined {
  const dir = dirname(path);
  try { return readlinkSync(dir).replace(/\/+$/, "").split("/").pop(); } catch { /* not a symlink */ }
  try { return basename(dirname(realpathSync(path))); } catch { return undefined; }
}

/** Check every configured search file. Missing ones are removed from `env` (fallback) and reported. */
export function checkSearchArtifacts(env: NodeJS.ProcessEnv = process.env, log: (m: string) => void = console.log): ArtifactStatus[] {
  const out: ArtifactStatus[] = [];
  for (const [k, what] of SEARCH_ARTIFACTS) {
    const path = env[k];
    if (!path) { out.push({ env: k, what }); continue; }
    if (!existsSync(path)) { delete env[k]; out.push({ env: k, what, path, missing: true }); continue; }
    out.push({ env: k, what, path, bytes: statSync(path).size });
  }
  const found = out.filter((a) => a.bytes !== undefined);
  const gen = found.length ? generationOf(found[0].path!) : undefined;
  const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`;
  if (found.length) log(`search build ${gen ?? "?"}: ${found.map((a) => `${a.what} ${mb(a.bytes!)}`).join(", ")} (${mb(found.reduce((s, a) => s + a.bytes!, 0))})`);
  for (const a of out.filter((x) => x.missing)) log(`warning: search ${a.what} not found at ${a.path} (${a.env}); falling back. Is the search build mounted at /search?`);
  if (!found.length && !out.some((a) => a.missing)) log("search build: none configured (raw catalog titles, bundled vectors)");
  return out;
}

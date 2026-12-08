/**
 * Evaluation backend for the search engine: cached `/api/v1/tables/{pid}` and `/api/v1/cubes/{pid}` JSON
 * (one file per PID) plus live `POST {origin}/api/v1/view`. Used by search_eval.ts and the vector index builder.
 * Read-only on the cache directory.
 */
import { readdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SearchBackend, TableDoc } from "../src/search/backend.ts";
import { toTableDoc } from "../src/search/backend.ts";
import type { CubeInfo, ViewResult, ViewSpec } from "../src/spec.ts";
import type { ViewOutcome } from "../src/view.ts";

export interface CacheBackendOptions {
  cacheDir: string; origin?: string; viewTimeoutMs?: number; userAgent?: string;
  /** Optional JSON file that persists vector -> {pid, coordinate} lookups. Production does an indexed DB lookup; the
   * harness otherwise calls the live series search (10-20 s), which would distort ID-route latency. */
  vectorCacheFile?: string;
}

export interface ViewLogEntry { ms: number; status: number; spec: ViewSpec }

export function loadTableDocs(cacheDir: string): { docs: TableDoc[]; buildId: string; normalizedBuildId: string } {
  const dir = join(cacheDir, "tables");
  const docs: TableDoc[] = [];
  let buildId = "", normalizedBuildId = "";
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json")).sort()) {
    const j = JSON.parse(readFileSync(join(dir, f), "utf8"));
    if (!j?.cube) continue;
    if (j.cube.queryable === false) continue;
    buildId ||= j.build_id ?? "";
    normalizedBuildId ||= j.normalized_build_id ?? "";
    docs.push(toTableDoc(j.cube));
  }
  return { docs, buildId, normalizedBuildId };
}

export function cacheBackend(opts: CacheBackendOptions): SearchBackend & { viewLog: ViewLogEntry[] } {
  const origin = (opts.origin ?? "https://statcan2.ca").replace(/\/+$/, "");
  const ua = opts.userAgent ?? "statcan2-u2-search-eval/1.0";
  let loaded: ReturnType<typeof loadTableDocs> | undefined;
  const load = () => (loaded ??= loadTableDocs(opts.cacheDir));
  const cubes = new Map<string, CubeInfo | undefined>();
  const vectors = new Map<string, Promise<{ pid: string; members: Record<string, number> } | undefined>>();
  const viewLog: ViewLogEntry[] = [];
  let disk: Record<string, { pid: string; coordinate: string } | null> | undefined;
  const vecDisk = () => (disk ??= opts.vectorCacheFile && existsSync(opts.vectorCacheFile)
    ? JSON.parse(readFileSync(opts.vectorCacheFile, "utf8")) : {}) as Record<string, { pid: string; coordinate: string } | null>;
  const backend = {
    viewLog,
    get key() { return `cache:${load().buildId}:${load().normalizedBuildId}`; },
    get buildId() { return load().buildId; },
    get normalizedBuildId() { return load().normalizedBuildId; },
    async tables() { return load().docs; },
    async cube(pid: string) {
      if (!cubes.has(pid)) {
        const p = join(opts.cacheDir, "cubes", `${pid}.json`);
        cubes.set(pid, existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as CubeInfo) ?? undefined : undefined);
      }
      return cubes.get(pid);
    },
    async view(spec: ViewSpec, signal?: AbortSignal): Promise<ViewOutcome> {
      const t = performance.now();
      const timeout = AbortSignal.timeout(opts.viewTimeoutMs ?? 30_000);
      const res = await fetch(`${origin}/api/v1/view`, {
        method: "POST", body: JSON.stringify(spec), signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { "content-type": "application/json", accept: "application/json", "user-agent": ua },
      });
      const body = await res.json().catch(() => ({})) as Record<string, unknown>;
      viewLog.push({ ms: performance.now() - t, status: res.status, spec });
      if (res.status === 200) return { kind: "ok", result: body as unknown as ViewResult };
      const status = ([400, 404, 422].includes(res.status) ? res.status : 422) as 400 | 404 | 422;
      return { kind: "invalid", status, error: String(body.error ?? `HTTP ${res.status}`) };
    },
    seriesByVector(vector: string) {
      const v = vector.toLowerCase();
      let p = vectors.get(v);
      if (!p) {
        p = (async () => {
          let hit = vecDisk()[v];
          if (hit === undefined) {
            const res = await fetch(`${origin}/api/v1/series?q=${encodeURIComponent(v)}&limit=1`, { headers: { accept: "application/json", "user-agent": ua } });
            if (!res.ok) return undefined;
            const j = await res.json() as { results?: Record<string, unknown>[] };
            const r = j.results?.[0];
            hit = r && String(r.vector).toLowerCase() === v ? { pid: String(r.pid), coordinate: String(r.coordinate ?? "") } : null;
            if (opts.vectorCacheFile) { vecDisk()[v] = hit; writeFileSync(opts.vectorCacheFile, JSON.stringify(vecDisk())); }
          }
          if (!hit) return undefined;
          const pid = hit.pid;
          const cube = await backend.cube(pid);
          if (!cube) return undefined;
          const ids = hit.coordinate.split(".").map(Number);
          const members: Record<string, number> = {};
          cube.dimensions.forEach((d, i) => { if (Number.isFinite(ids[i])) members[String(d.id)] = ids[i]; });
          return { pid, members };
        })();
        vectors.set(v, p);
      }
      return p;
    },
  };
  return backend;
}

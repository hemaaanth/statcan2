/**
 * Post-execution validator. A plan is only returned when its view actually renders current data:
 * the view runs (about 8 s timeout), every visible series has published points, and the data is not stale
 * (ends in 2019 or earlier) unless the query asks for history. Failing views are repaired once (empty members pruned,
 * or default/total members), then the next candidate table is tried by the engine.
 */
import type { ViewResult, ViewSpec } from "../spec.ts";
import type { SearchBackend } from "./backend.ts";

export const VIEW_TIMEOUT_MS = () => Number(process.env.STATCAN_VIEW_TIMEOUT_MS) || 8000;

export interface ViewSummary {
  ok: boolean;
  error?: string;
  series: number;
  visible: number;
  empty: number;
  /** Visible series with no published point, as (dimension id -> member ids) coordinates. */
  emptyKeys: { dim: number; ids: number[] }[][];
  nonnull: number;
  last: string | null;
  first: string | null;
}

export function summarize(v: ViewResult): ViewSummary {
  let nonnull = 0;
  let empty = 0;
  let last: string | null = null;
  let first: string | null = null;
  const emptyKeys: ViewSummary["emptyKeys"] = [];
  const visible = v.series.filter((s) => !s.hidden);
  for (const s of visible) {
    const n = s.points.filter((p) => p[2] !== null && p[2] !== undefined).length;
    nonnull += n;
    if (!n) { empty++; emptyKeys.push(s.coordinate.map((c) => ({ dim: c.dimension_id, ids: c.member_ids }))); continue; }
    for (const p of s.points) {
      if (p[2] === null || p[2] === undefined) continue;
      const d = p[1] || p[0];
      if (!last || d > last) last = d;
      if (!first || d < first) first = d;
    }
  }
  return { ok: true, series: v.series.length, visible: visible.length, empty, emptyKeys, nonnull, last, first };
}

export interface Freshness {
  /** Data must reach this date (inclusive) for a "current" answer. */
  floor: string;
  /** Anything ending before this is rejected outright on non-historical queries. */
  hard: string;
}

export function floorFor(opts: { census: boolean; historical: boolean; to?: string; year?: number }): Freshness {
  const y = opts.year ?? new Date().getUTCFullYear();
  let floor = opts.census ? `${y - 5}-01-01` : `${y - 3}-01-01`;
  let hard = "2020-01-01";
  if (opts.historical || opts.to) {
    // An explicit end year: data should reach that year; two years short is still usable.
    const ty = opts.to ? Number(opts.to.slice(0, 4)) : 1900;
    const to = `${ty}-01-01`;
    const soft = `${ty - 2}-01-01`;
    if (to < floor) floor = to;
    if (soft < hard) hard = soft;
    if (opts.historical && !opts.to) { floor = "1900-01-01"; hard = "1900-01-01"; }
  }
  return { floor, hard };
}

export type Verdict = "good" | "stale_ok" | "stale" | "empty" | "partial" | "error";

/** good: current; stale_ok: older than the floor but after the hard limit (kept as a last resort). */
export function judge(s: ViewSummary, f: Freshness): Verdict {
  if (!s.ok) return "error";
  if (!s.nonnull || !s.visible) return "empty";
  if (s.empty) return "partial";
  if (!s.last || s.last < f.hard) return "stale";
  return s.last >= f.floor ? "good" : "stale_ok";
}

export async function runChecked(backend: SearchBackend, spec: ViewSpec, signal?: AbortSignal):
  Promise<{ view?: ViewResult; summary: ViewSummary; ms: number }> {
  const t = performance.now();
  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => ctl.abort(), VIEW_TIMEOUT_MS());
  const bad = (error: string): ViewSummary => ({ ok: false, error, series: 0, visible: 0, empty: 0, emptyKeys: [], nonnull: 0, last: null, first: null });
  try {
    const out = await Promise.race([
      backend.view(spec, ctl.signal),
      new Promise<never>((_, rej) => ctl.signal.addEventListener("abort", () => rej(new Error("view timeout")), { once: true })),
    ]);
    if (out.kind !== "ok") return { summary: bad(out.error), ms: performance.now() - t };
    return { view: out.result, summary: summarize(out.result), ms: performance.now() - t };
  } catch (e) {
    if (signal?.aborted) throw e;
    return { summary: bad((e as Error).message), ms: performance.now() - t };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Remove series members that have no published points (one dimension at a time). Returns undefined when nothing
 * can be pruned without emptying a dimension.
 */
export function pruneEmpty(spec: ViewSpec, s: ViewSummary): ViewSpec | undefined {
  if (!s.empty || s.empty >= s.visible) return undefined;
  const next = structuredClone(spec);
  for (const layer of next.layers) {
    for (const [dim, sel] of Object.entries(layer.dims)) {
      if (!sel || sel.use !== "series" || !("in" in sel.members)) continue;
      const ids = (sel.members as { in: (number | string)[] }).in;
      const drop = new Set<number>();
      for (const key of s.emptyKeys) {
        const c = key.find((k) => String(k.dim) === dim);
        if (c && c.ids.length === 1) drop.add(c.ids[0]);
      }
      // Prune one series dimension per repair; the re-run view is validated again.
      const keep = ids.filter((id) => !drop.has(Number(id)));
      if (keep.length && keep.length < ids.length) {
        layer.dims[dim] = keep.length === 1 ? { ...sel, members: { eq: keep[0] } } : { ...sel, members: { in: keep } };
        return next;
      }
    }
  }
  return undefined;
}

/** Alternative de-duplication key: same table and same varying members means the same chart. */
export function specKey(spec: ViewSpec): string {
  return JSON.stringify(spec.layers.map((l) => [l.pid, Object.entries(l.dims).sort(([a], [b]) => a.localeCompare(b))]));
}

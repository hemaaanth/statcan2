/**
 * Benchmark runner for search v2 (AKI-123). Runs searchPlan over the cached catalog (live POST /view) for every query
 * of a benchmark split and writes a results file in the U1 grader format (grade.py / evaluate.py):
 *   {id: {status: "chart"|"decline", reason, caveat, primary: viewSummary, alternatives: [viewSummary], stages, total_ms,
 *         cost_usd, tokens}}
 *
 * usage: node test/search_eval.ts --bench benchmark.json --cache <dir> --out results/NAME.json [--split dev|test|all]
 *        [--only ID,ID] [--concurrency 1] [--vector-cache vectors.json]
 * Queries run one at a time by default so latency is clean. Not part of `npm test`.
 */
import { writeFileSync, readFileSync } from "node:fs";
import type { ViewResult, ViewSpec } from "../src/spec.ts";
import { searchPlan, type EngineResult } from "../src/search/engine.ts";
import { cacheBackend } from "./search_cache_backend.ts";

const argv = process.argv.slice(2);
const arg = (k: string, d?: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const bench = JSON.parse(readFileSync(arg("--bench", "/var/tmp/statcan-u1/benchmark.json")!, "utf8")) as { queries: { id: string; split: string; q: string }[] };
const split = arg("--split", "dev")!;
const only = arg("--only")?.split(",");
const out = arg("--out")!;
const conc = Number(arg("--concurrency", "1"));
if (!out) throw new Error("--out is required");

interface Summary { [k: string]: unknown }

/** Same shape as U1 sc.summarize_view. */
export function summarizeView(v: ViewResult | undefined, spec?: ViewSpec): Summary {
  if (!v) return { ok: false, http: 0, error: "no view" };
  const body = v as unknown as Record<string, any>;
  let lastAny: string | null = null;
  let nonnull = 0;
  const series = (body.series ?? []).map((s: any) => {
    const pts: any[] = s.points ?? [];
    const nn = pts.filter((p) => p[2] !== null && p[2] !== undefined);
    nonnull += nn.length;
    const last = nn.length ? nn[nn.length - 1][1] : null;
    if (last && (lastAny === null || last > lastAny)) lastAny = last;
    return { pid: s.pid, name: s.name, labels: (s.coordinate ?? []).map((c: any) => c.label),
      dims: Object.fromEntries((s.coordinate ?? []).map((c: any) => [String(c.dimension_id), c.label])),
      unit: s.unit, unit_family: s.unit_family, n_points: pts.length, n_nonnull: nn.length, last_nonnull: last,
      unpublished: s.unpublished, kind: s.kind };
  });
  const sp = (body.spec ?? spec ?? {}) as Record<string, any>;
  return { ok: true, title: body.title, subtitle: body.subtitle, period: body.period, x: body.x?.kind, n_series: series.length,
    nonnull_points: nonnull, last_nonnull: lastAny, warnings: (body.warnings ?? []).map((w: any) => w.code), gap_note: body.gap_note,
    series: series.slice(0, 40), transform: sp.transform, chart: sp.chart?.type,
    pids: [...new Set((sp.layers ?? []).map((l: any) => l.pid))].sort() };
}

function toResult(r: EngineResult): Record<string, unknown> {
  const { total, ...stages } = r.timings;
  const chart = r.status === "ok" && r.spec;
  return {
    status: chart ? "chart" : "decline", plan_status: r.status, reason: r.reason ?? null, caveat: null,
    primary: chart ? summarizeView(r.checked, r.spec) : null,
    // U2E: need_more answers carry verified alternatives too (the 1-Click metric grades them).
    alternatives: r.alternatives.map((a, i) => summarizeView(r.alternativeViews?.[i], a.spec)),
    alt_labels: r.alternatives.map((a) => a.label),
    stages, total_ms: total, cost_usd: r.usage.usd, tokens: { input: r.usage.input, cached: r.usage.cached, output: r.usage.output },
    n_llm_calls: r.usage.calls.length,
    llm_calls: r.usage.calls.map((c) => ({ label: c.label ?? null, model: c.model, ms: Math.round(c.ms), input: c.input, output: c.output })),
    planner: r.planner, spec: r.spec ?? null, steps: r.steps,
    // Full trace: rule / intent / merged ranked lists, picker slate, reserve, per-candidate verdicts and
    // per-call start/end offsets (ms from query start; llm.* spans are the individual model calls).
    trace: r.trace ?? null,
  };
}

process.env.STATCAN_EMBED_MODEL_DIR ??= "/var/tmp/statcan-u1/cache/fastembed/models--Qdrant--bge-small-en-v1.5-onnx-Q/snapshots/aa8f8b060edb00e03bfdd08813a2949946c8ba55";
const backend = cacheBackend({ cacheDir: arg("--cache", "/var/tmp/statcan-u1/cache")!, vectorCacheFile: arg("--vector-cache") });
const qs = bench.queries.filter((b) => (split === "all" || b.split === split) && (!only || only.includes(b.id)));

// Warm up: catalog load, ONNX session, HTTP keep-alive (not timed in the results).
await searchPlan(backend, "warm up query unemployment rate");

const results: Record<string, unknown> = {};
let next = 0;
async function worker() {
  while (next < qs.length) {
    const b = qs[next++];
    let res: Record<string, unknown>;
    try {
      res = toResult(await searchPlan(backend, b.q));
    } catch (e) {
      res = { status: "decline", reason: `error: ${(e as Error).message}`, primary: null, alternatives: [], fail_stage: "exception" };
    }
    results[b.id] = res;
    const p = res.primary as Summary | null;
    console.log(b.id, res.status, res.total_ms, p?.pids ?? "", (res.alternatives as unknown[]).length, String(res.reason ?? "").slice(0, 80),
      res.cost_usd ? `$${(res.cost_usd as number).toFixed(5)}` : "");
  }
}
await Promise.all(Array.from({ length: conc }, worker));
const ordered = Object.fromEntries(qs.filter((b) => results[b.id]).map((b) => [b.id, results[b.id]]));
writeFileSync(out, JSON.stringify(ordered, null, 1));
console.log("wrote", out);

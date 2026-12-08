/**
 * Search engine v2 (AKI-123): ID router -> intent (LLM or heuristic) -> hybrid retrieval (BM25 + bge-small, RRF) ->
 * deterministic rerank -> grounded table picker -> grounded member selector -> validated view -> alternatives.
 * Returns the public PlanResult shape. Works against any SearchBackend (DuckDB in production, cached JSON in evaluation).
 */
import type { CubeInfo, PlanResult, PlanStep, ViewResult, ViewSpec } from "../spec.ts";
import type { SearchBackend } from "./backend.ts";
import { getCatalog, getEmbedder } from "./catalog.ts";
import { censusTopic, QueryVectors, retrieve, SHOW_N, type ExtraSemantic } from "./hybrid.ts";
import { parseId, routeId } from "./idroute.ts";
import { heuristicIntent, understand, type Intent } from "./intent.ts";
import { buildSpec, describeSelection, heuristicSelect, selectMembers, specFromCoordinate, type MemberContext } from "./members.ts";
import { hasOpenAi, totalUsage, type LlmUsage } from "./openai.ts";
import { pickTable } from "./picker.ts";
import { tokens } from "./text.ts";
import { floorFor, judge, pruneEmpty, runChecked, specKey, type Freshness, type Verdict, type ViewSummary } from "./validate.ts";

/** Alternatives started for the top reranked tables before the picker answers. */
const ALT_PREFETCH = 8;
export const MAX_TRIES = () => Number(process.env.STATCAN_MAX_TABLE_TRIES) || 3;
/** Member selections started for the top reranked tables while the picker runs (0 turns this off). */
export const SPECULATE_N = () => process.env.STATCAN_SPECULATE_N === undefined ? 2 : Number(process.env.STATCAN_SPECULATE_N) || 0;
export const MAX_ALTERNATIVES = 5;
/** "parallel" (default): retrieval + picker start from the rule reading during the intent call. "serial": wait for the model. */
/** Parallel mode: pick again from the model's search when this many of its top 5 tables were not in the early list. */
const REPICK_MISS = () => Number(process.env.STATCAN_REPICK_MISS) || 2;
export const INTENT_MODE = () => (process.env.STATCAN_INTENT_MODE === "serial" ? "serial" : "parallel");
const ALT_BUDGET_MS = () => Number(process.env.STATCAN_ALT_BUDGET_MS) || 2500;

export interface EngineResult extends PlanResult {
  timings: Record<string, number>;
  usage: { input: number; cached: number; output: number; usd: number; calls: LlmUsage[] };
  /** The validated view of `spec` (always computed; the route attaches it only when asked). */
  checked?: ViewResult;
  /** Validated views of `alternatives`, same order (evaluation and debugging; not part of the public response). */
  alternativeViews?: (ViewResult | undefined)[];
}

export interface EngineOptions {
  signal?: AbortSignal;
  /** Semantic fallback when the local index or model is missing (OpenAI parquet embeddings). */
  extra?: ExtraSemantic;
}

interface Attempt { pid: string; spec: ViewSpec; view?: ViewResult; summary: ViewSummary; verdict: Verdict; label: string }

export async function searchPlan(backend: SearchBackend, input: string, opts: EngineOptions = {}): Promise<EngineResult> {
  const t0 = performance.now();
  const q = input.trim().replace(/\s+/g, " ");
  const { signal } = opts;
  const steps: PlanStep[] = [];
  const timings: Record<string, number> = {};
  const calls: LlmUsage[] = [];
  const step = (question: string, answer: string, source: PlanStep["source"], confidence: number | null = null) =>
    steps.push({ question, answer, confidence, source });
  const lap = (name: string, since: number) => { timings[name] = Math.round((timings[name] ?? 0) + performance.now() - since); };
  let planner: PlanResult["planner"] = "heuristic";
  const done = (status: PlanResult["status"], spec?: ViewSpec, alternatives: PlanResult["alternatives"] = [], reason?: string,
    checked?: ViewResult, alternativeViews?: (ViewResult | undefined)[]): EngineResult => {
    timings.total = Math.round(performance.now() - t0);
    const u = totalUsage(calls);
    return { status, q: input, ...(reason ? { reason } : {}), spec, alternatives, steps, planner, ms: timings.total,
      build_id: backend.buildId, normalized_build_id: backend.normalizedBuildId, timings, usage: { ...u, calls }, checked, alternativeViews };
  };

  let t = performance.now();
  const cat = await getCatalog(backend);
  const embedder = cat.vectors ? await getEmbedder() : undefined;
  lap("catalog", t);
  if (q.replace(/[^\p{L}\p{N}]/gu, "").length < 2) {
    step("intent", "too short", "rule");
    return done("need_more", undefined, [], "Continue typing: name a topic, for example “unemployment rate” or “housing starts in Ontario”.");
  }

  // ---- Step 0: identifiers
  if (parseId(q, cat)) {
    t = performance.now();
    const route = await routeId(q, cat, backend);
    lap("route", t);
    if (route?.kind === "vector_not_found") {
      step("route", `vector ${route.vector} not found`, "rule");
      return done("no_match", undefined, [], `No series with vector id ${route.vector} is published.`);
    }
    if (route) {
      const cube = await backend.cube(route.pid);
      if (cube) {
        step("route", `${route.kind} → ${route.pid}`, "rule", 1);
        const h = heuristicIntent(q.replace(/\bv\d+\b|\d{2}-?\d{2}-?\d{4}(-?\d{2})?|\d{3}-\d{4}/gi, " "), cat.gazetteer);
        const spec = route.kind === "vector" ? specFromCoordinate(cube, route.members)
          : buildSpec(cube, heuristicSelect(cube, { hints: [h.topic], q, intent: h }), h);
        t = performance.now();
        const r = await runChecked(backend, spec, signal);
        lap("view", t);
        if (r.view && r.summary.nonnull) return done("ok", spec, [], undefined, r.view);
        step("validation", r.summary.error ?? "no published points", "rule");
        return done("no_match", undefined, [], `Table ${route.pid} has no published data for this selection.`);
      }
    }
  }

  // ---- Step 1: intent. Embed the raw phrase while the model reads the query.
  const h = heuristicIntent(q, cat.gazetteer);
  const qv = new QueryVectors(embedder);
  if (h.status === "no_match" || (h.status === "need_more" && h.reason)) {
    step("intent", `${h.status}: ${h.reason}`, "rule");
    return done(h.status, undefined, [], h.reason);
  }
  qv.prefetch(h.search_phrases);
  const tIntent = performance.now();
  const uP = understand(q, cat.gazetteer, signal);
  // Parallel mode: retrieval and the picker start from the rule reading while the model reads the query. The model's
  // reading still decides declines, time, transform and members; a different place reading re-runs retrieval.
  const parallel = INTENT_MODE() === "parallel" && hasOpenAi() && h.status === "chart" && h.search_phrases.length > 0;

  const cubes = new Map<string, Promise<CubeInfo | undefined>>();
  const cubeOf = (pid: string) => {
    let c = cubes.get(pid);
    if (!c) { c = backend.cube(pid).catch(() => undefined); cubes.set(pid, c); }
    return c;
  };
  const search = async (it: Intent) => {
    const tr = performance.now();
    const core = [...new Set([...tokens(it.topic), ...tokens(h.topic)])];
    const ret = await retrieve(cat, { phrases: it.search_phrases, places: it.places, byProvince: it.geo_scope === "by_province", core,
      censusOk: censusTopic(q) },
      qv, cat.vectors ? undefined : opts.extra);
    lap("retrieve", tr);
    for (const [k, v] of Object.entries(ret.ms)) timings[`retrieve.${k}`] = Math.round((timings[`retrieve.${k}`] ?? 0) + v);
    const shown = ret.ranked.slice(0, SHOW_N).map((r) => r.pid);
    step("retrieval", `${ret.semantic} semantic; pool ${ret.pool.length}; top ${shown.slice(0, 5).join(", ")}`, "search");
    for (const pid of shown.slice(0, 2)) void cubeOf(pid);
    return shown;
  };
  const ctxOf = (it: Intent): MemberContext => ({ q, intent: it, hints: [it.topic, h.topic, ...it.member_hints] });
  const startPick = (it: Intent, shown: string[]) => {
    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const tp = performance.now();
    const pr = pickTable(q, it, shown, cat.byPid, ctl.signal)
      .then((r) => { lap("pick", tp); return r; })
      .finally(() => signal?.removeEventListener("abort", onAbort));
    pr.catch(() => undefined);
    return { pr, ctl };
  };
  // Speculative member selection for the top reranked tables, while the picker runs. Used when the picker agrees.
  type Members = Awaited<ReturnType<typeof selectMembers>>;
  let speculative = new Map<string, Promise<Members | undefined>>();
  const speculate = (shown: string[], c: MemberContext) => {
    const m = new Map<string, Promise<Members | undefined>>();
    for (const pid of shown.slice(0, SPECULATE_N())) m.set(pid, cubeOf(pid).then((cb) => (cb ? selectMembers(cb, c, signal) : undefined)).catch(() => undefined));
    return m;
  };
  const settleUnused = (m: Map<string, Promise<Members | undefined>>) => {
    for (const sp of m.values()) void sp.then((r) => { if (r?.usage) calls.push(r.usage); });
  };

  let shown: string[] = [];
  let early: ReturnType<typeof startPick> | undefined;
  if (parallel) {
    shown = await search(h);
    if (shown.length) {
      early = startPick(h, shown);
      speculative = speculate(shown, ctxOf(h));
    }
  }
  const u = await uP;
  lap("intent", tIntent);
  if (u.usage) calls.push(u.usage);
  if (u.error) step("intent_error", u.error.slice(0, 200), "rule");
  const intent: Intent = u.intent;
  planner = intent.source === "openai" ? "openai" : "heuristic";
  step("intent", JSON.stringify({ status: intent.status, phrases: intent.search_phrases, places: intent.places, geo: intent.geo_scope,
    time: intent.time, transform: intent.transform, broad: intent.is_broad, stat: intent.requested_statistic, compare: intent.compare }),
  intent.source === "openai" ? "openai" : "rule");
  const dropEarly = () => {
    if (!early) return;
    early.ctl.abort();
    void early.pr.then((r) => { if (r.usage) calls.push(r.usage); }, () => undefined);
    settleUnused(speculative);
    speculative = new Map();
    early = undefined;
  };
  if (intent.status !== "chart") { dropEarly(); return done(intent.status, undefined, [], intent.reason); }
  // The early (rule-reading) search stands unless the model reads the places or geography differently.
  if (early && !sameGeo(h, intent)) { step("intent_mode", "places differ from the rule reading: search again", "rule"); dropEarly(); }
  if (!early) {
    shown = await search(intent);
    if (shown.length) speculative = speculate(shown, ctxOf(intent));
  } else {
    // Search again with the model's phrases (fast, local). If its top tables are missing from the early list, the rule
    // reading missed the topic (typical for questions in plain words): pick again from the model's list.
    const shownL = await search(intent);
    const miss = shownL.slice(0, 5).filter((x) => !shown.includes(x)).length;
    if (shownL.length && miss >= REPICK_MISS()) {
      step("intent_mode", `model search found ${miss} new top tables: pick again`, "rule");
      dropEarly();
      shown = shownL;
      speculative = speculate(shown, ctxOf(intent));
    } else {
      step("intent_mode", "parallel: retrieval and picker started from the rule reading", "rule");
      // Members chosen from the rule reading are kept only when the model sees the same comparison.
      if (!sameCompare(h, intent)) { settleUnused(speculative); speculative = new Map(); }
    }
  }
  if (!shown.length) return done("no_match", undefined, [], "No Statistics Canada table matches this search.");
  const ctx = ctxOf(intent);

  const historical = intent.historical;
  const fresh = (cube: CubeInfo): Freshness => floorFor({ census: cube.family === "census_2021", historical, to: intent.time?.to });
  const tAlt = performance.now();
  const altMemo = new Map<string, Promise<Attempt | undefined>>();
  const altJob = (pid: string): Promise<Attempt | undefined> => {
    let j = altMemo.get(pid);
    if (!j) {
      j = (async (): Promise<Attempt | undefined> => {
        const cube = await cubeOf(pid);
        if (!cube) return undefined;
        const sel = heuristicSelect(cube, ctx);
        if (intent.places.length && sel.notes.some((n) => /not in this table/.test(n))) return undefined; // off-geography
        const spec = buildSpec(cube, sel, intent);
        const r = await runChecked(backend, spec, signal);
        return { pid, spec, view: r.view, summary: r.summary, verdict: judge(r.summary, fresh(cube)), label: cube.title };
      })().catch(() => undefined);
      altMemo.set(pid, j);
    }
    return j;
  };
  for (const pid of shown.slice(0, ALT_PREFETCH)) void altJob(pid);

  // ---- Step 2: picker over exactly the shown candidates.
  const p = await (early ?? startPick(intent, shown)).pr;
  if (p.usage) calls.push(p.usage);
  const pick = p.pick;
  step("table", `${pick.primary ?? "none"}${pick.secondary ? ` + ${pick.secondary}` : ""}${pick.reason ? ` — ${pick.reason}` : ""}`,
    pick.source === "openai" ? "openai" : "search");
  if (pick.dropped.length) step("picker_dropped", `ignored ids not shown: ${pick.dropped.join(", ")}`, "rule");
  if (p.error) step("picker_error", p.error.slice(0, 200), "rule");
  if (pick.none) { settleUnused(speculative); return done("no_match", undefined, [], pick.reason || "No Statistics Canada table publishes this measure."); }

  // Alternatives (deterministic members, no LLM) were started before the picker; add any the picker named.
  const altPids = [...new Set([...pick.alternatives.map((a) => a.pid), ...pick.order, ...shown.slice(0, ALT_PREFETCH)])]
    .filter((x) => x !== pick.primary).slice(0, 10);
  const angle = new Map(pick.alternatives.map((a) => [a.pid, a.angle]));
  const altJobs = altPids.map(altJob);

  // ---- Step 3: members + validation, over the picker's order.
  let best: Attempt | undefined;
  let fallback: Attempt | undefined;
  const tried: string[] = [];
  for (const pid of pick.order.slice(0, MAX_TRIES())) {
    const cube = await cubeOf(pid);
    if (!cube) continue;
    tried.push(pid);
    t = performance.now();
    const spec0 = speculative.get(pid);
    speculative.delete(pid);
    const m = (spec0 && await spec0) || await selectMembers(cube, ctx, signal);
    lap("members", t);
    if (m.usage) calls.push(m.usage);
    if (spec0) step("members_speculative", `${pid}: reused selection started during the picker`, "rule");
    if (m.dropped.length) step("members_dropped", `${pid}: ${m.dropped.join("; ")}`, "rule");
    if (m.error) step("members_error", m.error.slice(0, 200), "rule");
    for (const n of m.selection.notes) step("members_note", `${pid}: ${n}`, "rule");
    step("members", `${pid}: ${describeSelection(cube, m.selection)}`, m.selection.source === "openai" ? "openai" : "rule");
    const f = fresh(cube);
    const attempt = async (spec: ViewSpec, label: string): Promise<Attempt> => {
      const tv = performance.now();
      const r = await runChecked(backend, spec, signal);
      lap("view", tv);
      const a = { pid, spec, view: r.view, summary: r.summary, verdict: judge(r.summary, f), label };
      step("validation", `${pid} ${label}: ${a.verdict}${r.summary.last ? ` (last ${r.summary.last})` : ""}${r.summary.error ? ` ${r.summary.error.slice(0, 120)}` : ""}`, "rule");
      return a;
    };
    let a = await attempt(buildSpec(cube, m.selection, intent), "selected");
    if (a.verdict === "partial") {
      const pruned = pruneEmpty(a.spec, a.summary);
      if (pruned) a = await attempt(pruned, "pruned");
    }
    if (a.verdict !== "good") {
      const d = buildSpec(cube, heuristicSelect(cube, ctx, true), intent);
      if (specKey(d) !== specKey(a.spec)) {
        const b = await attempt(d, "defaults");
        if (rank(b.verdict) > rank(a.verdict)) a = b;
      }
    }
    if (a.verdict === "good") { best = a; break; }
    if (a.verdict === "stale_ok" && !fallback) fallback = a;
  }
  const chosen = best ?? fallback;
  if (!chosen) {
    return done("no_match", undefined, [], `No current data found for this search in ${tried.join(", ") || "the matching tables"}.`);
  }
  if (!best && fallback) step("freshness", `${fallback.pid} data ends ${fallback.summary.last}; no current table found`, "rule");

  // Unused speculative calls still cost tokens: count them when they settle (they normally finish during the picker).
  settleUnused(speculative);

  // ---- Alternatives: keep good, on-geography, distinct ones; stop waiting after the budget.
  const tWait = performance.now();
  const budget = Math.max(200, ALT_BUDGET_MS() - (tWait - tAlt));
  const settled: (Attempt | undefined)[] = new Array(altJobs.length);
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(altJobs.map((j, i) => j.then((x) => { settled[i] = x; }))),
    new Promise((r) => { timer = setTimeout(r, budget); }),
  ]);
  clearTimeout(timer);
  lap("alternatives", tWait); // extra wait after the main answer (the jobs themselves started before the picker)
  // Two charts with the same visible title and series names look the same to the user, even from different tables.
  const seen = new Set([specKey(chosen.spec), visibleKey(chosen.view)]);
  const usedPids = new Set([chosen.pid]);
  const alternatives: PlanResult["alternatives"] = [];
  const altViews: (ViewResult | undefined)[] = [];
  for (const a of settled) {
    if (!a || alternatives.length >= MAX_ALTERNATIVES) continue;
    if (a.verdict !== "good" && !(a.verdict === "stale_ok" && chosen.verdict !== "good")) continue;
    const vk = visibleKey(a.view);
    if (usedPids.has(a.pid) || seen.has(specKey(a.spec)) || seen.has(vk)) continue;
    usedPids.add(a.pid);
    seen.add(specKey(a.spec));
    seen.add(vk);
    alternatives.push({ label: (angle.get(a.pid) || a.label).slice(0, 80), spec: a.spec });
    altViews.push(a.view);
  }
  step("alternatives", `${alternatives.length} kept of ${altPids.length}`, "rule");
  return done("ok", chosen.spec, alternatives, undefined, chosen.view, altViews);
}

/** What the user sees: chart title plus series names. Empty views get a unique key so they never collide. */
export function visibleKey(v: ViewResult | undefined): string {
  const title = String(v?.title ?? "").trim().toLowerCase();
  const names = (v?.series ?? []).map((x) => String(x.name ?? "").trim().toLowerCase()).filter(Boolean).sort();
  if (!title && !names.length) return `none:${Math.random()}`;
  return `view:${title}|${names.join("|")}`;
}

const placeKey = (it: Intent) => [...new Set(it.places.map((p) => p.toLowerCase()))].sort().join("|");
const geoKey = (it: Intent) => (it.geo_scope === "by_province" || it.geo_scope === "by_cma" ? it.geo_scope : "national");
/** Same places and the same geography breakdown: retrieval from either reading finds the same tables. */
export function sameGeo(a: Intent, b: Intent): boolean { return placeKey(a) === placeKey(b) && geoKey(a) === geoKey(b); }
const sideKey = (it: Intent) => (it.compare ?? []).map((x) => x.toLowerCase().trim()).sort().join("|");
export function sameCompare(a: Intent, b: Intent): boolean { return sideKey(a) === sideKey(b); }

const rank = (v: Verdict) => ({ good: 5, stale_ok: 4, partial: 3, stale: 2, empty: 1, error: 0 })[v];

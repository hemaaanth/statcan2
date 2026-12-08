/**
 * Search engine v2 (AKI-123): ID router -> intent (LLM) in parallel with rule retrieval on the raw query -> retrieval on
 * the model's phrases -> one RRF-merged, reranked slate -> one grounded picker call -> member selection with an ask guard
 * (a table that lacks the asked place, product or category is rejected, never shown on its default) -> validated view ->
 * alternatives (parallel, time-boxed).
 * Returns the public PlanResult shape. Works against any SearchBackend (DuckDB in production, cached JSON in evaluation).
 */
import type { CubeInfo, PlanResult, PlanStep, ViewResult, ViewSpec } from "../spec.ts";
import type { SearchBackend } from "./backend.ts";
import { getCatalog, getEmbedder } from "./catalog.ts";
import { censusTopic, mergeRanked, QueryVectors, retrieve, SHOW_N, strongMatch, type ExtraSemantic, type Ranked, type RetrievalInput } from "./hybrid.ts";
import { parseId, routeId } from "./idroute.ts";
import { heuristicIntent, understand, type Intent } from "./intent.ts";
import { buildSpec, checkAsk, describeSelection, freshSiblings, hardIssue, headlineSelection, heuristicSelect, relaxSelection, repairAsk, selectionFromSpec, selectMembers,
  specFromCoordinate, type MemberContext, type Selection } from "./members.ts";
import { totalUsage, type LlmUsage } from "./openai.ts";
import { pickTable } from "./picker.ts";
import { tokens } from "./text.ts";
import { floorFor, judge, pruneEmpty, runChecked, specKey, type Freshness, type Verdict, type ViewSummary } from "./validate.ts";

export const MAX_TRIES = () => Number(process.env.STATCAN_MAX_TABLE_TRIES) || 3;
/** Candidates examined by the ask guard (a rejected candidate costs at most one member call, no view). */
const GUARD_N = () => Number(process.env.STATCAN_GUARD_CANDIDATES) || 6;
export const MAX_ALTERNATIVES = 5;
/** Alternatives run in parallel with the main answer; after this many ms from the pick, they are dropped. */
const ALT_BUDGET_MS = () => Number(process.env.STATCAN_ALT_BUDGET_MS) || 1500;
const ALT_CANDIDATES = 8;

/** Debug trace: full ranked lists, the picker slate, guard decisions and call start/end offsets (ms from query start). */
export interface EngineTrace {
  rule: TraceRank[]; intent: TraceRank[]; merged: TraceRank[];
  slate: string[]; reserve: string[];
  pick?: { primary: string | null; secondary: string | null; alternatives: { pid: string; angle: string }[]; none: boolean; reason?: string; source: string; reserve?: string };
  candidates: { pid: string; stage: string; issues: string[]; verdict?: Verdict }[];
  spans: { label: string; start: number; end: number }[];
}
type TraceRank = { pid: string; score: number; cov?: number; geo?: number; fresh?: number };

export interface EngineResult extends PlanResult {
  timings: Record<string, number>;
  usage: { input: number; cached: number; output: number; usd: number; calls: LlmUsage[] };
  /** The validated view of `spec` (always computed; the route attaches it only when asked). */
  checked?: ViewResult;
  /** Validated views of `alternatives`, same order (evaluation and debugging; not part of the public response). */
  alternativeViews?: (ViewResult | undefined)[];
  trace?: EngineTrace;
}

export interface EngineOptions {
  signal?: AbortSignal;
  /** Semantic fallback when the local index or model is missing (OpenAI parquet embeddings). */
  extra?: ExtraSemantic;
}

interface Attempt { pid: string; spec: ViewSpec; view?: ViewResult; summary: ViewSummary; verdict: Verdict; label: string }

const r3 = (x: number | undefined) => (x === undefined ? undefined : Math.round(x * 1000) / 1000);
const traceRank = (l: Ranked[]): TraceRank[] => l.map((r) => ({ pid: r.pid, score: r3(r.score)!, cov: r3(r.cov), geo: r3(r.geo), fresh: r3(r.fresh) }));

export async function searchPlan(backend: SearchBackend, input: string, opts: EngineOptions = {}): Promise<EngineResult> {
  const t0 = performance.now();
  const q = input.trim().replace(/\s+/g, " ");
  const { signal } = opts;
  const steps: PlanStep[] = [];
  const timings: Record<string, number> = {};
  const calls: LlmUsage[] = [];
  const trace: EngineTrace = { rule: [], intent: [], merged: [], slate: [], reserve: [], candidates: [], spans: [] };
  const span = (label: string, start: number, end = performance.now()) =>
    trace.spans.push({ label, start: Math.round(start - t0), end: Math.round(end - t0) });
  const step = (question: string, answer: string, source: PlanStep["source"], confidence: number | null = null) =>
    steps.push({ question, answer, confidence, source });
  const lap = (name: string, since: number) => { timings[name] = Math.round((timings[name] ?? 0) + performance.now() - since); };
  const call = (u: LlmUsage | undefined) => { if (!u) return; calls.push(u); if (u.start !== undefined && u.end !== undefined) span(`llm.${u.label ?? "call"}`, u.start, u.end); };
  let planner: PlanResult["planner"] = "heuristic";
  const done = (status: PlanResult["status"], spec?: ViewSpec, alternatives: PlanResult["alternatives"] = [], reason?: string,
    checked?: ViewResult, alternativeViews?: (ViewResult | undefined)[]): EngineResult => {
    timings.total = Math.round(performance.now() - t0);
    const u = totalUsage(calls);
    trace.spans.sort((a, b) => a.start - b.start);
    return { status, q: input, ...(reason ? { reason } : {}), spec, alternatives, steps, planner, ms: timings.total,
      build_id: backend.buildId, normalized_build_id: backend.normalizedBuildId, timings, usage: { ...u, calls }, checked, alternativeViews, trace };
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

  // ---- Step 1: intent (model) and rule retrieval on the raw query, in parallel.
  const h = heuristicIntent(q, cat.gazetteer);
  const qv = new QueryVectors(embedder);
  if (h.status === "no_match" || (h.status === "need_more" && h.reason)) {
    step("intent", `${h.status}: ${h.reason}`, "rule");
    return done(h.status, undefined, [], h.reason);
  }
  qv.prefetch(h.search_phrases);
  const tIntent = performance.now();
  const uP = understand(q, cat.gazetteer, signal);
  const censusOk = censusTopic(q);
  const inputOf = (it: Intent): RetrievalInput => ({ phrases: it.search_phrases, places: it.places, byProvince: it.geo_scope === "by_province",
    core: [...new Set([...tokens(it.topic), ...tokens(h.topic)])], censusOk });
  // The semantic fallback (OpenAI parquet embeddings) is used whenever there is no local embedder.
  const search = async (name: string, it: Intent) => {
    const tr = performance.now();
    const ret = await retrieve(cat, inputOf(it), qv, opts.extra);
    lap(`retrieve.${name}`, tr);
    span(`retrieve.${name}`, tr);
    for (const [k, v] of Object.entries(ret.ms)) timings[`retrieve.${name}.${k}`] = Math.round(v);
    return ret;
  };
  const ruleP = h.status === "chart" && h.search_phrases.length ? search("rule", h) : Promise.resolve(undefined);
  ruleP.catch(() => undefined);

  const u = await uP;
  lap("intent", tIntent);
  call(u.usage);
  if (u.error) step("intent_error", u.error.slice(0, 200), "rule");
  const intent: Intent = u.intent;
  planner = intent.source === "openai" ? "openai" : "heuristic";
  step("intent", JSON.stringify({ status: intent.status, phrases: intent.search_phrases, places: intent.places, geo: intent.geo_scope,
    time: intent.time, transform: intent.transform, index_base: intent.index_base ?? null, broad: intent.is_broad,
    stat: intent.requested_statistic, compare: intent.compare, hints: intent.member_hints }), intent.source === "openai" ? "openai" : "rule");
  if (intent.status !== "chart") return done(intent.status, undefined, [], intent.reason);

  // ---- Step 2: retrieval on the model's phrases, merged with the rule list into one slate.
  const ruleRet = await ruleP;
  const sameReading = intent.source !== "openai" && ruleRet;
  const intentRet = sameReading ? ruleRet : await search("intent", intent);
  const tm = performance.now();
  const input0 = inputOf(intent);
  const merged = mergeRanked(cat, [ruleRet?.pool ?? [], intentRet.pool], input0);
  lap("merge", tm);
  trace.rule = traceRank(ruleRet?.ranked ?? []);
  trace.intent = traceRank(intentRet.ranked);
  trace.merged = traceRank(merged);
  const shown = merged.slice(0, SHOW_N).map((r) => r.pid);
  const reserve = merged.slice(SHOW_N, 2 * SHOW_N);
  trace.reserve = reserve.map((r) => r.pid);
  const newFromIntent = intentRet.ranked.slice(0, SHOW_N).filter((r) => !(ruleRet?.ranked ?? []).slice(0, SHOW_N).some((x) => x.pid === r.pid)).length;
  step("retrieval", `${intentRet.semantic} semantic; rule ${ruleRet?.ranked.length ?? 0} + model ${intentRet.ranked.length} (${newFromIntent} new in top ${SHOW_N}); top ${shown.slice(0, 5).join(", ")}`, "search");
  if (!shown.length) return done("no_match", undefined, [], "No Statistics Canada table matches this search.");

  const cubes = new Map<string, Promise<CubeInfo | undefined>>();
  const cubeOf = (pid: string) => {
    let c = cubes.get(pid);
    if (!c) { c = backend.cube(pid).catch(() => undefined); cubes.set(pid, c); }
    return c;
  };
  for (const pid of shown.slice(0, 2)) void cubeOf(pid);

  // ---- Step 3: one picker call over the merged slate.
  const tp = performance.now();
  const p = await pickTable(q, intent, shown, cat.byPid, signal);
  lap("pick", tp);
  call(p.usage);
  trace.slate = p.slate ?? shown.map((pid, i) => `c${i}: ${pid}`);
  let pick = p.pick;
  step("table", `${pick.primary ?? "none"}${pick.secondary ? ` + ${pick.secondary}` : ""}${pick.reason ? ` — ${pick.reason}` : ""}`,
    pick.source === "openai" ? "openai" : "search");
  if (pick.dropped.length) step("picker_dropped", `ignored ids not shown: ${pick.dropped.join(", ")}`, "rule");
  if (p.error) step("picker_error", p.error.slice(0, 200), "rule");
  let fromReserve: string | undefined;
  if (pick.none) {
    // Before declining: a strong match just below the slate (ranks 16-30) means the slate missed it, not that no table exists.
    const strong = reserve.find((r) => strongMatch(cat, r, input0.core));
    if (!strong) {
      trace.pick = { ...pick, source: pick.source };
      return done("no_match", undefined, [], pick.reason || "No Statistics Canada table publishes this measure.");
    }
    fromReserve = strong.pid;
    step("table_reserve", `picker found none in the top ${SHOW_N}; strong match at rank ${merged.indexOf(strong) + 1}: ${strong.pid}`, "rule");
    pick = { ...pick, primary: strong.pid, none: false, order: [strong.pid] };
  }
  trace.pick = { primary: pick.primary, secondary: pick.secondary, alternatives: pick.alternatives, none: pick.none, reason: pick.reason,
    source: pick.source, ...(fromReserve ? { reserve: fromReserve } : {}) };
  for (const pid of pick.order.slice(0, 3)) void cubeOf(pid);
  const ctx: MemberContext = { q, intent, hints: [intent.topic, h.topic, ...intent.member_hints] };
  const historical = intent.historical;
  const fresh = (cube: CubeInfo): Freshness => floorFor({ census: cube.family === "census_2021", historical, to: intent.time?.to });

  // ---- Alternatives: deterministic members, no LLM, in parallel with the main answer, same ask guard.
  const tAlt = performance.now();
  const angle = new Map(pick.alternatives.map((a) => [a.pid, a.angle]));
  const altPids = [...new Set([...pick.alternatives.map((a) => a.pid), ...shown.slice(0, ALT_CANDIDATES)])]
    .filter((x) => x !== pick.primary).slice(0, ALT_CANDIDATES);
  const altJobs = altPids.map((pid) => (async (): Promise<Attempt | undefined> => {
    const cube = await cubeOf(pid);
    if (!cube) return undefined;
    const sel = heuristicSelect(cube, ctx);
    if (checkAsk(cube, sel, ctx).some(hardIssue)) return undefined; // off-geography or missing the asked product
    const spec = buildSpec(cube, sel, intent);
    const r = await runChecked(backend, spec, signal);
    return { pid, spec, view: r.view, summary: r.summary, verdict: judge(r.summary, fresh(cube)), label: cube.title };
  })().catch(() => undefined));

  // ---- Step 4: members + ask guard + validation, over the picker's order.
  const attempt = async (pid: string, cube: CubeInfo, spec: ViewSpec, label: string): Promise<Attempt> => {
    const tv = performance.now();
    const r = await runChecked(backend, spec, signal);
    lap("view", tv);
    span(`view.${pid}.${label}`, tv);
    const a = { pid, spec, view: r.view, summary: r.summary, verdict: judge(r.summary, fresh(cube)), label };
    step("validation", `${pid} ${label}: ${a.verdict}${r.summary.last ? ` (last ${r.summary.last})` : ""}${r.summary.error ? ` ${r.summary.error.slice(0, 120)}` : ""}`, "rule");
    return a;
  };
  const guard = (pid: string, stage: string, issues: string[], verdict?: Verdict) => {
    trace.candidates.push({ pid, stage, issues, ...(verdict ? { verdict } : {}) });
    if (issues.length) step("ask_guard", `${pid} ${stage}: ${issues.join("; ")}`, "rule");
  };
  /** Validate one selection; a pruned or relaxed repair must still show what was asked. */
  const validate = async (pid: string, cube: CubeInfo, sel: Selection, spec: ViewSpec, issues0: string[]): Promise<Attempt> => {
    let a = await attempt(pid, cube, spec, "selected");
    if (a.verdict === "partial" && spec.layers.length === 1) {
      const pruned = pruneEmpty(a.spec, a.summary);
      if (pruned) {
        const iss = checkAsk(cube, selectionFromSpec(cube, pruned, sel), ctx).filter((x) => !issues0.includes(x));
        if (iss.length) guard(pid, "pruned", iss);
        else a = await attempt(pid, cube, pruned, "pruned");
      }
    }
    // Repair ladder for an empty or stale view: keep query-matched members, then headline members. Each step keeps
    // geography, the compared series and the unit, and must still pass the ask guard (never strips the asked category).
    const keys = new Set([specKey(spec), specKey(a.spec)]);
    for (const [label, relaxed] of [["relaxed", relaxSelection(cube, sel, ctx)], ["headline", headlineSelection(cube, sel)]] as const) {
      if (a.verdict === "good" || spec.layers.length !== 1) break;
      const rs = buildSpec(cube, relaxed, intent);
      if (keys.has(specKey(rs))) continue;
      keys.add(specKey(rs));
      const iss = checkAsk(cube, relaxed, ctx).filter((x) => !issues0.includes(x));
      if (iss.length) { guard(pid, label, iss); continue; }
      const b = await attempt(pid, cube, rs, label);
      if (rank(b.verdict) > rank(a.verdict)) a = b;
    }
    if (a.verdict !== "good" && spec.layers.length === 1) {
      const b = await freshSibling(pid, cube, sel, issues0, a);
      if (b && rank(b.verdict) > rank(a.verdict)) a = b;
    }
    return a;
  };
  /**
   * A stale series in a table that goes on: probe its sibling members in one view and switch to a current one with the
   * same unit that still passes the ask guard. The switch is said in the steps (never silent).
   */
  const freshSibling = async (pid: string, cube: CubeInfo, sel: Selection, issues0: string[], prev: Attempt): Promise<Attempt | undefined> => {
    const fs = freshSiblings(cube, sel);
    if (!fs) return undefined;
    const probeSel: Selection = { ...sel, picks: new Map(sel.picks).set(fs.dim, [fs.current, ...fs.siblings]), seriesDim: fs.dim };
    const tp = performance.now();
    const probe = await runChecked(backend, buildSpec(cube, probeSel, intent), signal);
    span(`view.${pid}.sibling_probe`, tp);
    if (!probe.view) return undefined;
    const info = new Map<number, { last: string | null; unit?: string }>();
    for (const s of probe.view.series) {
      const id = s.coordinate.find((c) => c.dimension_id === fs.dim)?.member_ids?.[0];
      if (id === undefined) continue;
      let last: string | null = null;
      for (const p of s.points) if (p[2] !== null && p[2] !== undefined) { const d = p[1] || p[0]; if (!last || d > last) last = d; }
      info.set(Number(id), { last, unit: s.unit });
    }
    const curInfo = info.get(fs.current.id);
    const floor = fresh(cube).floor;
    for (const m of fs.siblings) {
      const i = info.get(m.id);
      if (!i?.last || i.last < floor) continue;
      if (curInfo?.unit && i.unit && curInfo.unit !== i.unit) continue; // never switch units
      const next: Selection = { ...sel, picks: new Map(sel.picks).set(fs.dim, [m]) };
      const iss = checkAsk(cube, next, ctx).filter((x) => !issues0.includes(x));
      if (iss.length) { guard(pid, "fresh sibling", iss); continue; }
      const b = await attempt(pid, cube, buildSpec(cube, next, intent), "fresh sibling");
      if (b.verdict === "good") {
        const was = prev.summary.last ? `ends ${prev.summary.last.slice(0, 7)}` : "has no data for this selection";
        step("fresh_sibling", `${pid}: "${fs.current.label}" ${was}; showing "${m.label}" instead (current, same unit)`, "rule");
        return b;
      }
    }
    return undefined;
  };

  type Members = Awaited<ReturnType<typeof selectMembers>>;
  const membersOf = async (pid: string, cube: CubeInfo): Promise<Members> => {
    const tmem = performance.now();
    const m = await selectMembers(cube, ctx, signal);
    lap("members", tmem);
    span(`members.${pid}`, tmem);
    call(m.usage);
    if (m.why) step("members_why", `${pid}: ${m.why}`, "rule");
    if (m.dropped.length) step("members_dropped", `${pid}: ${m.dropped.join("; ")}`, "rule");
    if (m.error) step("members_error", m.error.slice(0, 200), "rule");
    for (const n of m.selection.notes) step("members_note", `${pid}: ${n}`, "rule");
    step("members", `${pid}: ${describeSelection(cube, m.selection)}`, m.selection.source === "openai" ? "openai" : "rule");
    return m;
  };

  let best: Attempt | undefined;
  let fallback: Attempt | undefined;
  /** Candidates that show the table's measure but miss a soft part of the ask (a compared side, a sub-category). */
  const soft: { pid: string; cube: CubeInfo; sel: Selection; spec: ViewSpec; issues: string[] }[] = [];
  const tried: string[] = [];
  let views = 0;
  for (const pid of pick.order.slice(0, GUARD_N())) {
    if (views >= MAX_TRIES()) break;
    const cube = await cubeOf(pid);
    if (!cube) continue;
    tried.push(pid);
    // Geography is fixed by the reading: a table without the named places is rejected before any member call.
    const pre = checkAsk(cube, heuristicSelect(cube, ctx), ctx).filter((x) => /^(place not in|no (province|city) breakdown)/.test(x));
    if (pre.length) { guard(pid, "geography", pre); continue; }
    const m = await membersOf(pid, cube);
    let sel = m.selection;
    let issues = checkAsk(cube, sel, ctx);
    if (issues.length && !issues.some(hardIssue)) {
      const fixed = repairAsk(cube, sel, ctx);
      if (fixed) {
        const iss = checkAsk(cube, fixed, ctx);
        if (iss.length < issues.length) { sel = fixed; issues = iss; step("members_repair", `${pid}: ${describeSelection(cube, sel)}`, "rule"); }
      }
    }
    let spec = buildSpec(cube, sel, intent);
    // Comparison whose second side lives in another table: two layers (one table is preferred when it has both sides).
    if (pid === pick.primary && pick.secondary && issues.some((x) => x.startsWith("compared side"))) {
      const two = await secondLayer(cube, sel, pick.secondary);
      if (two) { spec = two.spec; issues = two.issues; step("secondary", `${pid} + ${pick.secondary}: two layers`, "rule"); }
    }
    if (issues.some(hardIssue)) { guard(pid, "members", issues); continue; }
    if (issues.length) { guard(pid, "members (soft)", issues); soft.push({ pid, cube, sel, spec, issues }); continue; }
    guard(pid, "members", []);
    views++;
    const a = await validate(pid, cube, sel, spec, []);
    trace.candidates.push({ pid, stage: "view", issues: [], verdict: a.verdict });
    if (a.verdict === "good") { best = a; break; }
    if (a.verdict === "stale_ok" && !fallback) fallback = a;
  }
  // No candidate shows everything asked: the best soft candidate, with the gap said in the steps.
  if (!best && !fallback) {
    for (const c of soft.slice(0, 2)) {
      const a = await validate(c.pid, c.cube, c.sel, c.spec, c.issues);
      trace.candidates.push({ pid: c.pid, stage: "view (soft)", issues: c.issues, verdict: a.verdict });
      if (a.verdict === "good" || a.verdict === "stale_ok") {
        step("ask_gap", `${c.pid} shown without: ${c.issues.join("; ")}`, "rule");
        if (a.verdict === "good") { best = a; break; }
        fallback ??= a;
      }
    }
  }
  const chosen = best ?? fallback;
  if (!chosen) {
    void Promise.allSettled(altJobs);
    return done("no_match", undefined, [], `No table found that shows this request${tried.length ? ` (checked ${tried.join(", ")})` : ""}.`);
  }
  if (!best && fallback) step("freshness", `${fallback.pid} data ends ${fallback.summary.last}; no current table found`, "rule");

  // ---- Alternatives: keep good, distinct ones that finished within the budget.
  const tWait = performance.now();
  const budget = Math.max(0, ALT_BUDGET_MS() - (tWait - tAlt));
  const settled: (Attempt | undefined)[] = new Array(altJobs.length);
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(altJobs.map((j, i) => j.then((x) => { settled[i] = x; }))),
    new Promise((r) => { timer = setTimeout(r, budget); }),
  ]);
  clearTimeout(timer);
  lap("alternatives", tWait); // extra wait after the main answer
  span("alternatives", tAlt);
  const seen = new Set([specKey(chosen.spec), visibleKey(chosen.view)]);
  const usedPids = new Set(chosen.spec.layers.map((l) => l.pid));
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
  step("alternatives", `${alternatives.length} kept of ${altPids.length} (${settled.filter((x) => x !== undefined).length} finished in time)`, "rule");
  return done("ok", chosen.spec, alternatives, undefined, chosen.view, altViews);

  /** Second layer for a comparison: each side must be shown by one of the two layers; neither layer may miss a place or product. */
  async function secondLayer(cube: CubeInfo, sel: Selection, pid2: string): Promise<{ spec: ViewSpec; issues: string[] } | undefined> {
    const cube2 = await cubeOf(pid2);
    if (!cube2) return undefined;
    const m2 = await membersOf(pid2, cube2);
    const noCmp: MemberContext = { ...ctx, intent: { ...intent, compare: null } };
    const hard = [...checkAsk(cube, sel, noCmp), ...checkAsk(cube2, m2.selection, noCmp)].filter(hardIssue);
    const said = (c: CubeInfo, s: Selection) => new Set([...tokens(c.title), ...[...s.picks.values()].flat().flatMap((x) => tokens(x.label))]);
    const a = said(cube, sel);
    const b = said(cube2, m2.selection);
    const miss = (intent.compare ?? []).filter((side) => { const st = tokens(side); return st.length > 0 && !st.some((x) => a.has(x) || b.has(x)); });
    const issues = [...hard, ...(miss.length ? [`compared side not in either table: ${miss.join(", ")}`] : [])];
    return { spec: buildSpec(cube, sel, intent, [{ cube: cube2, sel: m2.selection }]), issues };
  }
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

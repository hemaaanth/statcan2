/**
 * Search engine v2, U2E "H12-1call" (AKI-123): ID router -> deterministic reading (rules: places, time, transform,
 * acronyms) -> rule retrieval (BM25 + local bge-small + member coordinates; an LLM query rewrite only when the top K looks
 * weak) -> ONE pick_and_bind call over the top 12 cards with their coordinates -> binding (a members call only when a
 * required member was not carried) -> validated, verified view -> verified alternatives built in parallel.
 * No chart means need_more with 3-5 verified alternatives, except for out-of-scope queries (declined with a reason).
 * Returns the public PlanResult shape. Works against any SearchBackend (DuckDB in production, cached JSON in evaluation).
 */
import type { CubeInfo, PlanResult, PlanStep, ViewResult, ViewSpec } from "../spec.ts";
import type { SearchBackend, TableDoc } from "./backend.ts";
import { getCatalog, getEmbedder } from "./catalog.ts";
import { censusTopic, mergeRanked, QueryVectors, retrieve, type ExtraSemantic, type Ranked, type RetrievalInput } from "./hybrid.ts";
import { parseId, routeId } from "./idroute.ts";
import { heuristicIntent, llmIntent, readModelTime, type Intent } from "./intent.ts";
import { bindSelection, buildSpec, checkAsk, describeSelection, freshSiblings, hardIssue, headlineSelection, heuristicSelect, needsModelWhy, relaxSelection, repairAsk,
  secondCallWhy, selectionFromSpec, selectMembers, specFromCoordinate, type MemberContext, type Selection } from "./members.ts";
import { hasOpenAi, llmErrorCode, totalUsage, type LlmUsage } from "./openai.ts";
import { pickAndBind, promote, TIER_TEXT, topicRelevant, type Bind } from "./picker.ts";
import { tokens } from "./text.ts";
import type { Coord } from "./memindex.ts";
import type { Gazetteer } from "./places.ts";
import { hardOf, verifyView } from "./verify.ts";
import { floorFor, judge, pruneEmpty, runChecked, specKey, type Freshness, type Verdict, type ViewSummary } from "./validate.ts";

export const MAX_TRIES = () => Number(process.env.STATCAN_MAX_TABLE_TRIES) || 3;
/** Candidates examined by the ask guard (a rejected candidate costs no view). */
const GUARD_N = () => Number(process.env.STATCAN_GUARD_CANDIDATES) || 6;
export const MAX_ALTERNATIVES = 5;
/** need_more answers carry at least this many verified alternatives when they exist. */
export const MIN_ALTERNATIVES = 3;
/** Cards the one pick_and_bind call sees. */
export const BIND_K = () => Number(process.env.STATCAN_BIND_K) || 12;
/** Alternatives run in parallel with the main answer; after this many ms from the pick, they are dropped. */
const ALT_BUDGET_MS = () => Number(process.env.STATCAN_ALT_BUDGET_MS) || 1500;
/** U2C: time to find a passing candidate after the first verifier failure. */
const VERIFY_BUDGET_MS = () => Number(process.env.STATCAN_VERIFY_BUDGET_MS) || 2000;
/** U2C: extra current tables tried when only an old view was found. */
const FRESH_EXTRA = 2;
const ALT_CANDIDATES = 8;
/** A lone verified alternative is shown as the answer only when it ranks in the retrieval top N (and shares the topic). */
export const LONE_TOP_N = 3;
/** U2E: below this best coverage in the top K, the reading is weak and one LLM query rewrite runs (STATCAN_WEAK_REWRITE=0 turns it off). */
const WEAK_COV = () => Number(process.env.STATCAN_WEAK_COV ?? 0.5);

/** Debug trace: full ranked lists, the bind slate, guard decisions and call start/end offsets (ms from query start). */
export interface EngineTrace {
  rule: TraceRank[]; intent: TraceRank[]; merged: TraceRank[];
  slate: string[]; reserve: string[];
  pick?: { primary: string | null; alternatives: { pid: string; angle: string }[]; none: boolean; reason?: string; source: string; note?: string;
    action?: string; members?: Record<string, number[]>; geo?: string | null; transform?: string | null; since?: string | null };
  candidates: { pid: string; stage: string; issues: string[]; verdict?: Verdict }[];
  spans: { label: string; start: number; end: number }[];
  weak?: { cov: number; rewrite: boolean };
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

interface Attempt { pid: string; spec: ViewSpec; view?: ViewResult; summary: ViewSummary; verdict: Verdict; label: string;
  /** Passed the verifier (no hard issue) / passed the ask guard with no soft issue. */
  verified?: boolean; clean?: boolean; scope?: string }
/** U2D: at most this many more views after the first hard verifier failure. */
const VERIFY_RETRIES = () => intEnv("STATCAN_VERIFY_RETRIES", 1);
/** Members LLM calls per query: the first plus one retry. Past the cap, candidates keep the deterministic selection. */
export const MEMBERS_CALLS = () => intEnv("STATCAN_MEMBERS_CALLS", 2);
/** A non-negative integer from the env; unset, empty, non-numeric or negative gives the default (never NaN, so a cap holds). */
export function intEnv(name: string, def: number): number {
  const raw = process.env[name]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return def;
  return Number(raw);
}
/** U2D: the least extra wait for verified alternatives when the main answer failed. */
const ALT_MIN_WAIT_MS = () => intEnv("STATCAN_ALT_MIN_WAIT_MS", 600);

/** U2D: an alternative's label says what the chart actually shows: table title, then its series (or its fixed members). */
export function altLabel(title: string, view: ViewResult | undefined, scope = ""): string {
  const ser = (view?.series ?? []).filter((s) => !s.hidden);
  let what = "";
  if (ser.length > 1) what = ser.slice(0, 3).map((s) => s.name).join(", ") + (ser.length > 3 ? ` +${ser.length - 3}` : "");
  else if (ser.length === 1) what = ser[0].coordinate.map((c) => c.label).filter((l, i, a) => l && a.indexOf(l) === i).join(" · ");
  const t = title.replace(/\s+/g, " ").trim();
  const tag = scope ? ` (${scope})` : "";
  const out = what ? `${t} — ${what}` : t;
  return out.length + tag.length > 120 ? `${out.slice(0, 117 - tag.length)}...${tag}` : `${out}${tag}`;
}

/** U2E: the scope an alternative label must say (discontinued, census snapshot, a narrow program or sector table). */
export function scopeOf(d: TableDoc | undefined): string {
  if (!d) return "";
  if (d.archived !== "2") return "discontinued";
  if (d.family === "census_2021") return "2021 Census";
  return d.tier && !d.tier.startsWith("headline") ? TIER_TEXT[d.tier] ?? "" : "";
}

/**
 * U2E: lay the pick_and_bind gap fills over the rule reading. A place, time or transform the rules read always wins;
 * the model only fills what the rules left empty (a place through the gazetteer, "provinces" / "cities" as a breakdown).
 */
export function mergeBind(h: Intent, b: Pick2, gaz: Gazetteer): Intent {
  const out: Intent = { ...h };
  if (b.geo && !h.places.length && h.geo_scope === "national") {
    if (/\bprovinc/i.test(b.geo)) out.geo_scope = "by_province";
    else if (/\b(cit(y|ies)|metro\w*|cmas?)\b/i.test(b.geo) && !gaz.find(b.geo).length) out.geo_scope = "by_cma";
    else {
      const ps = gaz.find(b.geo).map((x) => x.label).filter((l) => l.toLowerCase() !== "canada");
      if (ps.length) { out.places = [...new Set(ps)]; out.geo_scope = "places"; out.is_comparison = h.is_comparison || ps.length >= 2; }
    }
  }
  if (b.since && !h.time && !h.index_base) {
    const t = readModelTime(`${b.since}..`);
    if (t) { out.time = t; out.historical = false; }
  }
  if (b.transform && b.transform !== "level" && h.transform === "level" && !h.index_base && process.env.STATCAN_BIND_TRANSFORM !== "0")
    out.transform = b.transform;
  return out;
}
type Pick2 = Pick<Bind, "geo" | "since" | "transform">;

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

  // ---- Step 1: deterministic reading (places, time, transform, acronyms, decline rules). No model call.
  const h = heuristicIntent(q, cat.gazetteer);
  step("intent", JSON.stringify({ status: h.status, phrases: h.search_phrases, places: h.places, geo: h.geo_scope, time: h.time,
    transform: h.transform, index_base: h.index_base ?? null, broad: h.is_broad, stat: h.requested_statistic, compare: h.compare, hints: h.member_hints }), "rule");
  // Out of scope (forecast, private person, weather, foreign, "why", how-to) or no topic at all: declined with the reason.
  if (h.status !== "chart" || !h.search_phrases.length)
    return done(h.status === "chart" ? "need_more" : h.status, undefined, [], h.reason || "Name a topic, for example “unemployment rate in Ontario”.");

  // ---- Step 2: rule retrieval (BM25 + local vectors + member coordinates feed the rerank).
  const qv = new QueryVectors(embedder);
  qv.prefetch(h.search_phrases);
  const censusOk = censusTopic(q);
  const inputOf = (it: Intent): RetrievalInput => ({ phrases: it.search_phrases, places: h.places, byProvince: h.geo_scope === "by_province",
    core: [...new Set([...tokens(it.topic), ...tokens(h.topic)])], censusOk, q });
  const search = async (name: string, it: Intent) => {
    const tr = performance.now();
    const ret = await retrieve(cat, inputOf(it), qv, opts.extra);
    lap(`retrieve.${name}`, tr);
    span(`retrieve.${name}`, tr);
    for (const [k, v] of Object.entries(ret.ms)) timings[`retrieve.${name}.${k}`] = Math.round(v);
    return ret;
  };
  const K = BIND_K();
  const tRet = performance.now();
  const ruleRet = await search("rule", h);
  let merged = mergeRanked(cat, [ruleRet.pool], inputOf(h));
  lap("retrieve", tRet);
  trace.rule = traceRank(ruleRet.ranked);

  // Weak reading: no top-K card covers half the query. One model rewrite of the query, used for retrieval only.
  const cov = Math.max(0, ...merged.slice(0, K).map((r) => r.cov ?? 0));
  const weak = cov < WEAK_COV();
  trace.weak = { cov: r3(cov)!, rewrite: false };
  if (weak && process.env.STATCAN_WEAK_REWRITE !== "0" && hasOpenAi()) {
    const tw = performance.now();
    try {
      const u = await llmIntent(q, cat.gazetteer, signal);
      call(u.usage);
      if (u.intent.status === "chart" && u.intent.search_phrases.length) {
        const rw = await search("rewrite", u.intent);
        trace.intent = traceRank(rw.ranked);
        merged = mergeRanked(cat, [ruleRet.pool, rw.pool], inputOf(u.intent));
        trace.weak.rewrite = true;
        step("rewrite", `weak top ${K} (best coverage ${cov.toFixed(2)}); model phrases ${JSON.stringify(u.intent.search_phrases)}`, "openai");
      }
    } catch (e) {
      if (signal?.aborted) throw e;
      call((e as { usage?: LlmUsage }).usage);
      step("rewrite_error", llmErrorCode(e), "rule");
    }
    lap("rewrite", tw);
  }
  trace.merged = traceRank(merged);
  if (!merged.length) return done("no_match", undefined, [], "No Statistics Canada table matches this search.");

  // ---- Step 3: matched member coordinates for the top 30 (member index, local), then the top-K slate.
  const tc = performance.now();
  const order = merged.map((r) => r.pid).filter((pid) => cat.byPid.has(pid));
  const coords = cat.members ? cat.members.coordsFor(coordPhrases(h, h.topic), order.slice(0, 30)) : new Map<string, Coord[]>();
  const { slate, promoted } = promote(q, h, order, K, cat.byPid, coords);
  lap("coords", tc);
  if (promoted) step("promote", `${promoted} moved into the top ${K} (covers more of the query)`, "rule");
  const reserve = order.filter((pid) => !slate.includes(pid)).slice(0, K);
  trace.slate = slate.map((pid, i) => `c${i}: ${pid}`);
  trace.reserve = reserve;
  step("retrieval", `${ruleRet.semantic} semantic; top ${slate.slice(0, 5).join(", ")}`, "search");

  const cubes = new Map<string, Promise<CubeInfo | undefined>>();
  const cubeOf = (pid: string) => {
    let c = cubes.get(pid);
    if (!c) { c = backend.cube(pid).catch(() => undefined); cubes.set(pid, c); }
    return c;
  };
  for (const pid of slate.slice(0, 2)) void cubeOf(pid);

  // ---- Step 4: ONE pick_and_bind call: action, table, member picks, gap fills, alternative tables.
  const tp = performance.now();
  const pb = await pickAndBind(q, h, slate, cat.byPid, coords, signal);
  lap("pick_and_bind", tp);
  call(pb.failed);
  call(pb.usage);
  if (pb.error) step("bind_error", pb.error, "rule");
  const b = pb.bind;
  const modelBound = Boolean(pb.usage) && !pb.error && b.pick.source === "openai";
  if (modelBound) planner = "openai";
  const intent = mergeBind(h, b, cat.gazetteer);
  let pick = b.pick;
  step("table", `${b.action}: ${pick.primary ?? "none"}${pick.reason ? ` — ${pick.reason}` : ""}`, modelBound ? "openai" : "search");
  if (pick.dropped.length) step("bind_dropped", `ignored ids not shown: ${pick.dropped.join(", ")}`, "rule");
  if (intent !== h && (intent.places !== h.places || intent.time !== h.time || intent.transform !== h.transform || intent.geo_scope !== h.geo_scope))
    step("bind_fill", JSON.stringify({ places: intent.places, geo: intent.geo_scope, time: intent.time, transform: intent.transform }), "openai");
  let action = b.action;
  if (action === "clarify" && intent.is_broad && !intent.compare?.length) {
    // A broad topic always has a headline table: the slate order stands.
    step("table_broad", `clarify on a broad topic; using the top-ranked candidate ${slate[0]}`, "rule");
    action = "chart";
    pick = { ...pick, primary: slate[0], none: false, order: [...slate] };
  }
  const memberPicks = Object.fromEntries([...b.members].map(([d, ms]) => [String(d), ms]));
  trace.pick = { primary: pick.primary, alternatives: pick.alternatives, none: pick.none, reason: pick.reason, source: pick.source, note: pick.note,
    action, members: memberPicks, geo: b.geo, transform: b.transform, since: b.since };
  for (const pid of pick.order.slice(0, 3)) void cubeOf(pid);
  const ctx: MemberContext = { q, intent, hints: [intent.topic, h.topic, ...intent.member_hints], coords };
  const historical = intent.historical;
  const fresh = (cube: CubeInfo): Freshness => floorFor({ census: cube.family === "census_2021", historical, to: intent.time?.to });

  // ---- Alternatives: deterministic members (no LLM), started now, in parallel with the main answer; same ask guard and verifier.
  const verifyOn = process.env.STATCAN_VERIFY !== "0";
  const tAlt = performance.now();
  const angle = new Map(pick.alternatives.map((a) => [a.pid, a.angle]));
  const altJob = (pid: string) => (async (): Promise<Attempt | undefined> => {
    const cube = await cubeOf(pid);
    if (!cube) return undefined;
    const sel = heuristicSelect(cube, ctx);
    const iss = checkAsk(cube, sel, ctx);
    if (iss.some(hardIssue)) return undefined; // off-geography or missing the asked product
    const spec = buildSpec(cube, sel, intent);
    const r = await runChecked(backend, spec, signal);
    const verified = !verifyOn || !r.view || !hardOf(verifyView(r.view, cube, intent, q, fresh(cube))).length;
    return { pid, spec, view: r.view, summary: r.summary, verdict: judge(r.summary, fresh(cube)), label: cube.title, verified, clean: !iss.length,
      scope: scopeOf(cat.byPid.get(pid)) };
  })().catch(() => undefined);
  const altPids = [...new Set([...pick.alternatives.map((a) => a.pid), ...slate])].filter((x) => x !== pick.primary).slice(0, ALT_CANDIDATES);
  const alts: { pid: string; job: Promise<Attempt | undefined> }[] = altPids.map((pid) => ({ pid, job: altJob(pid) }));
  // ---- Step 5: binding + ask guard + validation, over the pick order.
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


  type Members = { selection: Selection; dropped: string[]; usage?: LlmUsage; error?: string; why?: string | null };
  /**
   * The chosen table takes the pick_and_bind member picks; any other table starts from the deterministic selection.
   * A members call runs only when a required member was not among the carried coordinates (secondCallWhy).
   */
  let membersCalls = 0;
  const membersOf = async (pid: string, cube: CubeInfo): Promise<Members> => {
    const tmem = performance.now();
    const bound = modelBound && pid === b.pick.primary;
    let base: Selection;
    let dropped: string[] = [];
    if (bound) ({ selection: base, dropped } = bindSelection(cube, ctx, b.members));
    else base = heuristicSelect(cube, ctx);
    // The model saw this table's coordinates: a dimension it left alone is its decision, not a gap.
    const boundDims = new Set(bound ? (coords.get(pid) ?? []).map((c) => c.dimId) : []);
    const why = process.env.STATCAN_SECOND_ON_HEADLINE === "1" && !bound ? needsModelWhy(cube, base, ctx) : secondCallWhy(cube, base, ctx, boundDims);
    let m: Members = { selection: base, dropped, why };
    if (why && membersCalls >= MEMBERS_CALLS()) step("members_cap", `${pid}: ${why}; members call cap reached (${MEMBERS_CALLS()})`, "rule");
    else if (why) {
      membersCalls++;
      const r = await selectMembers(cube, ctx, signal, { base, why });
      m = { ...r, dropped: [...dropped, ...r.dropped] };
      call(r.usage);
      lap("members", tmem);
      span(`members.${pid}`, tmem);
    }
    if (m.why) step("members_why", `${pid}: ${m.why}`, "rule");
    if (m.dropped.length) step("members_dropped", `${pid}: ${m.dropped.join("; ")}`, "rule");
    if (m.error) step("members_error", m.error, "rule");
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
  /** U2C verifier: a current view that fails a hard check is held back; the loop goes on within a short budget. */
  let vfail: Attempt | undefined;
  /** U2D: views run when the first hard verifier failure happened (then at most VERIFY_RETRIES more). */
  let vfailAt = -1;
  let deadline = Infinity;
  const passes = (pid: string, cube: CubeInfo, a: Attempt, stage: string): boolean => {
    if (!verifyOn || !a.view || (a.verdict !== "good" && a.verdict !== "stale_ok")) return true;
    const tv = performance.now();
    const vi = verifyView(a.view, cube, intent, q, fresh(cube));
    lap("verify", tv);
    if (!vi.length) return true;
    step("verify", `${pid}: ${vi.map((x) => `${x.hard ? "fail" : "warn"} ${x.check}: ${x.text}`).join("; ")}`, "rule");
    trace.candidates.push({ pid, stage: `verify ${stage}`, issues: vi.map((x) => `${x.hard ? "hard" : "soft"} ${x.check}: ${x.text}`) });
    if (!hardOf(vi).length) return true;
    if (!vfail) vfailAt = views;
    vfail ??= a;
    if (deadline === Infinity) deadline = performance.now() + VERIFY_BUDGET_MS();
    return false;
  };
  /** Freshness: when only an old view was found, current active tables in the merged top 15 that were not tried. */
  const freshExtra = (): string[] => {
    const floor = floorFor({ census: false, historical, to: intent.time?.to }).floor;
    return order.slice(0, 15).filter((pid) => {
      const d = cat.byPid.get(pid);
      return d && !tried.includes(pid) && d.archived === "2" && (d.period_max ?? "") >= floor;
    }).slice(0, FRESH_EXTRA);
  };
  if (action === "chart") {
    const queue = pick.order.slice(0, GUARD_N());
    let maxViews = MAX_TRIES();
    let extended = false;
    for (let i = 0; ; i++) {
      if (i >= queue.length || views >= maxViews) {
        if (best || extended || !verifyOn || (!fallback && !vfail)) break;
        extended = true;
        const extra = freshExtra();
        if (!extra.length) break;
        step("freshness", `no current view that fits; trying current tables ${extra.join(", ")}`, "rule");
        queue.splice(i, queue.length - i, ...extra);
        maxViews = views + extra.length;
      }
      if (performance.now() > deadline) { step("verify", "retry budget spent", "rule"); break; }
      if (vfail && views - vfailAt >= VERIFY_RETRIES()) { step("verify", `retry cap reached (${VERIFY_RETRIES()})`, "rule"); break; }
      const pid = queue[i];
      // A table the pick did not choose becomes the answer only when it shares the query's topic.
      if (pid !== pick.primary && !topicRelevant(cat.byPid.get(pid), q, intent)) {
        guard(pid, "topic", ["off topic: no content word shared with the query; not tried as the answer"]);
        continue;
      }
      const cube = await cubeOf(pid);
      if (!cube) continue;
      tried.push(pid);
      // Geography is fixed by the reading: a table without the named places is rejected before any member work.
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
      const spec = buildSpec(cube, sel, intent);
      if (issues.some(hardIssue)) { guard(pid, "members", issues); continue; }
      if (issues.length) { guard(pid, "members (soft)", issues); soft.push({ pid, cube, sel, spec, issues }); continue; }
      guard(pid, "members", []);
      views++;
      const a = await validate(pid, cube, sel, spec, []);
      trace.candidates.push({ pid, stage: "view", issues: [], verdict: a.verdict });
      if (!passes(pid, cube, a, "view")) continue;
      if (a.verdict === "good") { best = a; break; }
      if (a.verdict === "stale_ok" && !fallback) fallback = a;
    }
    // No candidate shows everything asked: the best soft candidate, with the gap said in the steps.
    if (!best && !fallback) {
      for (const c of soft.slice(0, 2)) {
        if (vfail && views - vfailAt >= VERIFY_RETRIES()) break;
        views++;
        const a = await validate(c.pid, c.cube, c.sel, c.spec, c.issues);
        trace.candidates.push({ pid: c.pid, stage: "view (soft)", issues: c.issues, verdict: a.verdict });
        if (!passes(c.pid, c.cube, a, "soft")) continue;
        if (a.verdict === "good" || a.verdict === "stale_ok") {
          step("ask_gap", `${c.pid} shown without: ${c.issues.join("; ")}`, "rule");
          if (a.verdict === "good") { best = a; break; }
          fallback ??= a;
        }
      }
    }
  }
  const chosen = best ?? fallback;

  /** Verified, distinct alternatives that finished within the budget, labelled from what they render and their scope. */
  const seen = new Set<string>(chosen ? [specKey(chosen.spec), visibleKey(chosen.view)] : []);
  const usedPids = new Set<string>(chosen ? chosen.spec.layers.map((l) => l.pid) : []);
  const kept: Attempt[] = [];
  let unverified = 0;
  let finished = 0;
  const collect = async (jobs: typeof alts, budget: number) => {
    const settled: (Attempt | undefined)[] = new Array(jobs.length);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(jobs.map((j, i) => j.job.then((x) => { settled[i] = x; }))),
      new Promise((r) => { timer = setTimeout(r, budget); }),
    ]);
    clearTimeout(timer);
    for (const a of settled) {
      if (a) finished++;
      if (!a || kept.length >= MAX_ALTERNATIVES) continue;
      if (a.verdict !== "good" && !(a.verdict === "stale_ok" && chosen?.verdict !== "good")) continue;
      if (!a.verified) { unverified++; continue; }
      const vk = visibleKey(a.view);
      if (usedPids.has(a.pid) || seen.has(specKey(a.spec)) || seen.has(vk)) continue;
      usedPids.add(a.pid);
      seen.add(specKey(a.spec));
      seen.add(vk);
      kept.push(a);
    }
  };
  const gather = async (minWait: number, widen: boolean) => {
    const tWait = performance.now();
    await collect(alts, Math.max(minWait, ALT_BUDGET_MS() - (tWait - tAlt)));
    // need_more: fewer than MIN_ALTERNATIVES verified views; widen to the next ranked tables once, under a short budget.
    if (widen && kept.length < MIN_ALTERNATIVES) {
      const more = order.filter((pid) => !altPids.includes(pid) && !usedPids.has(pid) && pid !== pick.primary).slice(0, 6);
      if (more.length) await collect(more.map((pid) => ({ pid, job: altJob(pid) })), Number(process.env.STATCAN_ALT_WIDEN_MS) || 800);
    }
    lap("alternatives", tWait); // extra wait after the main answer
    span("alternatives", tAlt);
    step("alternatives", `${kept.length} verified kept (${finished} finished in time, ${unverified} failed the verifier)`, "rule");
  };
  const asAlts = (xs: Attempt[]) => xs.map((a) => ({ label: altLabel(angle.get(a.pid) && !a.view ? angle.get(a.pid)! : a.label, a.view, a.scope), spec: a.spec }));

  if (!chosen) {
    // Never a dead end when verified views exist: one clean verified view is shown; otherwise the user picks.
    await gather(ALT_MIN_WAIT_MS(), true);
    if (action === "chart" && kept.length === 1 && kept[0].clean && kept[0].verdict === "good") {
      // Shown as the answer only when it is a top-3 retrieval result and shares the query's topic; else listed below.
      const top = slate.slice(0, LONE_TOP_N).includes(kept[0].pid);
      const rel = topicRelevant(cat.byPid.get(kept[0].pid), q, intent);
      if (top && rel) {
        step("alternatives", `${kept[0].pid}: the only verified view; shown`, "rule");
        return done("ok", kept[0].spec, [], undefined, kept[0].view, []);
      }
      step("alternatives", `${kept[0].pid}: the only verified view, not shown as the answer (${top ? "" : `not in the top ${LONE_TOP_N}`}${!top && !rel ? "; " : ""}${rel ? "" : "off topic"})`, "rule");
    }
    const why = action === "refuse" ? (pick.reason?.trim() || "No Statistics Canada table publishes exactly this measure.")
      : action === "clarify" ? (pick.reason?.trim() || "This could mean several different tables.")
      : vfail ? "No table shows exactly this." : "No table shows all of this.";
    const said = /[.!?]$/.test(why) ? why : `${why}.`;
    if (kept.length) return done("need_more", undefined, asAlts(kept), `${said} Verified views that come close are listed below.`, undefined, kept.map((a) => a.view));
    return done("no_match", undefined, [], `${said} No related table has a verified view for this request.`);
  }
  if (!best && fallback) step("freshness", `${fallback.pid} data ends ${fallback.summary.last}; no current table found`, "rule");

  await gather(0, false);
  return done("ok", chosen.spec, asAlts(kept), undefined, chosen.view, kept.map((a) => a.view));
}

/** What the user sees: chart title plus series names. Empty views get a unique key so they never collide. */
/** Phrases whose member coordinates are looked up: compared sides, member words, the statistic and the topic. No places. */
export function coordPhrases(intent: Intent, ruleTopic: string): string[] {
  const placeL = new Set(intent.places.map((p) => p.toLowerCase()));
  const sides = intent.places.length < 2 ? intent.compare ?? [] : [];
  return [...new Set([...sides, ...intent.member_hints, intent.topic, intent.requested_statistic ?? "", ruleTopic]
    .map((x) => x.trim()).filter((x) => x && !placeL.has(x.toLowerCase())))];
}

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


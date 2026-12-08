/**
 * Step 3: grounded member selection for one table (layer), then the ViewSpec.
 *
 * Deterministic part (always runs, and is the offline path): geography from the gazetteer (default Canada), compared
 * categories paired on one dimension, greedy token-overlap members for the rest, defaults (totals) elsewhere.
 * LLM part (one call per layer): the model sees each non-geography dimension with ranked candidate members (ids) and
 * picks members + the series dimension. Every id is validated against the shown candidates; error measures, inverse
 * members and headcounts-for-dollars are rejected deterministically and replaced by the heuristic choice.
 */
import type { ChartType, CubeDimension, CubeInfo, CubeMember, DimensionSel, TimeWindow, Transform, ViewSpec } from "../spec.ts";
import { ACRONYM, type Intent } from "./intent.ts";
import { chatJson, hasOpenAi, MODELS, type LlmUsage } from "./openai.ts";
import { PROVINCES } from "./places.ts";
import { TIME_WORDS, TRANSFORM_WORDS } from "./hybrid.ts";
import { fold, tokens } from "./text.ts";

export const MAX_SERIES = 15;

const PREFER_DEFAULT = [/^total\b/i, /^all\b/i, /^both/i, /^estimate$/i, /^seasonally adjusted$/i, /^canada$/i, /^value$/i, /^number$/i,
  /^persons$/i, /15 years and over/i, /^all ages/i, /^total, all/i];
const STRONG_DEFAULT = /^(all|both|total, all|all ages|total[,-]? (all|both))\b|^canada$|^estimate$|^seasonally adjusted$|15 years and over/i;
/** Statistical quality measures: never a chart's subject unless asked for. */
export const ERROR_MEASURE = /\b(standard error|coefficient of variation|confidence interval|low 95%|high 95%|lower bound|upper bound|quality indicator|margin of error|symbol legend|data quality)\b/i;
/** Inverse or residual members ("Not in the labour force", "Non-...", "excluding ..."). */
export const INVERSE = /^(not |non-|non |excluding |except |other than |all other|other )/i;
const DOLLARS = /\$|dollar|wage|earning|salar|income|price|cost|expenditure|spending|value|revenue|sales/i;
const HEADCOUNT = /^(number of|persons?|employees?|people|count|jobs?|workers?|individuals|households)\b|\b(headcount|number of (persons|employees|people|jobs|workers))\b/i;

export interface Selection {
  pid: string;
  /** Dimension id -> chosen members (one = fixed, several = series). */
  picks: Map<number, CubeMember[]>;
  seriesDim: number | null;
  notes: string[];
  source: "openai" | "heuristic";
}

const norm = (s: string) => fold(s).replace(/\s+/g, " ").trim();

/** Some tables tag their geography dimension as a plain category; the name still says so. */
export const isGeo = (d: CubeDimension) => d.role === "geography" || /^geograph/i.test(d.name);

/** Headline member: the country, else a top-level total ("Total, all ...", "Both sexes", "All ages"), else the published default. */
export function defaultMember(d: CubeDimension): CubeMember {
  const ms = d.members;
  if (isGeo(d)) {
    const c = ms.find((m) => m.roles.includes("country")) ?? ms.find((m) => /^canada\b/i.test(m.label) && m.depth === 0);
    if (c) return c;
  }
  const live = ms.filter((m) => !m.terminated && allowed(m.label, ""));
  const top = live.filter((m) => m.depth === 0);
  // Score top-level members: an explicit "all/both/total, all" label beats the published default, which beats a
  // bare total role ("Total, one-parent households" is a sub-total, not the headline).
  const rank = (m: CubeMember) => (STRONG_DEFAULT.test(m.label) ? 4 : 0) + (m.id === d.default_member_id ? 2 : 0) +
    (m.roles.includes("total") ? 1 : 0) + (PREFER_DEFAULT.some((rx) => rx.test(m.label)) ? 1 : 0);
  for (const pool of [top, live]) {
    let best: CubeMember | undefined;
    let bs = 0;
    for (const m of pool) { const r = rank(m); if (r > bs) { bs = r; best = m; } }
    if (best) return best;
  }
  return ms.find((m) => m.id === d.default_member_id) ?? top[0] ?? live[0] ?? ms[0];
}

/** Members for place labels: exact label, then "Label, ..." / "Label (...)", then whole-word; prefer live, shallow, short. */
export function geoMembers(d: CubeDimension, labels: string[]): CubeMember[] {
  const out: CubeMember[] = [];
  for (const lab of labels) {
    const l = norm(lab);
    let hit = d.members.filter((m) => norm(m.label) === l);
    if (!hit.length) hit = d.members.filter((m) => norm(m.label).startsWith(`${l},`) || norm(m.label).startsWith(`${l} (`));
    if (!hit.length) {
      const rx = new RegExp(`(?<![a-z0-9])${l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`);
      hit = d.members.filter((m) => rx.test(norm(m.label)));
    }
    if (hit.length) {
      hit.sort((a, b) => Number(a.terminated) - Number(b.terminated) || a.depth - b.depth || a.label.length - b.label.length);
      if (!out.some((m) => m.id === hit[0].id)) out.push(hit[0]);
    }
  }
  return out;
}

function provinceMembers(d: CubeDimension): CubeMember[] {
  const byRole = d.members.filter((m) => (m.roles.includes("province") || m.roles.includes("territory")) && !m.terminated);
  if (byRole.length >= 5) return byRole.slice(0, MAX_SERIES);
  return geoMembers(d, PROVINCES).filter((m) => !m.terminated).slice(0, MAX_SERIES);
}

const CMA_RX = new RegExp(`, (${PROVINCES.join("|")})( part)?(, |$)`);
function cmaMembers(d: CubeDimension): CubeMember[] {
  return d.members.filter((m) => CMA_RX.test(m.label) && m.depth <= 2 && !m.terminated).slice(0, MAX_SERIES);
}

interface Scored { score: number; m: CubeMember }

/** U1 `_best_member`: token overlap / sqrt(label length), minus terminated and depth. Title words do not count. */
export function bestMember(d: CubeDimension, qt: Set<string>, titleT: Set<string> = new Set(), q = ""): Scored | undefined {
  let best: Scored | undefined;
  for (const m of d.members) {
    const lt = new Set(tokens(m.label));
    if (!lt.size) continue;
    // Words the table title already says ("gas" in a greenhouse gas table) do not select a member.
    const ov = [...lt].filter((t) => qt.has(t) && !titleT.has(t));
    // A top-level total that only repeats the title ("Milk production, total") is still a fine headline pick.
    const titleTotal = !ov.length && m.depth === 0 && m.roles.includes("total") && [...lt].some((t) => qt.has(t));
    if (!ov.length && !titleTotal) continue;
    let s = (titleTotal ? 0.3 : ov.length / Math.sqrt(lt.size)) - (m.terminated ? 0.5 : 0) - 0.05 * m.depth;
    if (!allowed(m.label, q)) s -= 1;
    if (!best || s > best.score) best = { score: s, m };
  }
  return best;
}

/** Deterministic member guard: error measures and inverse members only when the query asks for them. */
export function allowed(label: string, q: string): boolean {
  if (ERROR_MEASURE.test(label) && !ERROR_MEASURE.test(q) && !/\b(error|variation|confidence|quality)\b/i.test(q)) return false;
  if (INVERSE.test(label) && !/\b(not|non|excluding|except|other)\b/i.test(q)) return false;
  return true;
}

export interface MemberContext {
  /** Raw query words that describe members (topic + synonyms), without places and time. */
  hints: string[];
  q: string;
  intent: Intent;
}

/** Plain words for official member labels (StatCan uses ICD and survey terms). Keys and values are raw words. */
const MEMBER_SYNONYMS: Record<string, string> = {
  cancer: "malignant neoplasms", cancers: "malignant neoplasms", tumour: "neoplasms", tumor: "neoplasms",
  "heart": "heart diseases", stroke: "cerebrovascular diseases", suicide: "intentional self-harm", overdose: "poisoning",
  flu: "influenza", diabetes: "diabetes mellitus", dementia: "alzheimer", covid: "covid-19",
  pay: "wages", salary: "wages", salaries: "wages", jobs: "employment", jobless: "unemployment",
  petrol: "gasoline", dairy: "milk",
};

/** Add synonym tokens: "cancer" also matches "Malignant neoplasms". */
export function withSynonyms(ts: Set<string>, raw: string[]): Set<string> {
  for (const h of raw) for (const w of h.toLowerCase().split(/[^a-z0-9-]+/)) {
    const syn = MEMBER_SYNONYMS[w];
    if (syn) for (const t of tokens(syn)) ts.add(t);
  }
  return ts;
}

function hintTokens(ctx: MemberContext): Set<string> {
  const s = withSynonyms(new Set(ctx.hints.flatMap((h) => tokens(h))), [...ctx.hints, ctx.q]);
  for (const t of TIME_WORDS) s.delete(t);
  return s;
}

function compareSides(ctx: MemberContext): string[] | null {
  const sides = ctx.intent.compare;
  if (!sides || sides.length < 2 || ctx.intent.places.length >= 2) return null;
  return sides;
}

/** Deterministic selection (offline path and LLM fallback). `defaults` = keep only geography and compared sides. */
export function heuristicSelect(cube: CubeInfo, ctx: MemberContext, defaults = false): Selection {
  const picks = new Map<number, CubeMember[]>();
  const notes: string[] = [];
  let seriesDim: number | null = null;
  const qt = hintTokens(ctx);
  const titleT = new Set(tokens(cube.title));
  const sides = compareSides(ctx);
  if (sides) {
    let best: { s: number; d: CubeDimension; ms: CubeMember[] } | undefined;
    for (const d of cube.dimensions) {
      if (isGeo(d)) continue;
      const ps = sides.map((s) => bestMember(d, new Set(tokens(s)), new Set(), ctx.q));
      if (ps.every(Boolean) && new Set(ps.map((p) => p!.m.id)).size === ps.length) {
        const s = ps.reduce((a, p) => a + p!.score, 0);
        if (!best || s > best.s) best = { s, d, ms: ps.map((p) => p!.m) };
      }
    }
    if (best) { picks.set(best.d.id, best.ms); seriesDim = best.d.id; }
  }
  const left = defaults ? new Set<string>() : new Set(qt);
  const cands: { s: number; d: CubeDimension; m: CubeMember }[] = [];
  for (const d of cube.dimensions) {
    if (isGeo(d) || picks.has(d.id)) continue;
    const b = bestMember(d, left, titleT, ctx.q);
    if (b && b.score > 0) cands.push({ s: b.score, d, m: b.m });
  }
  cands.sort((a, b) => b.s - a.s);
  for (const { d, m } of cands) {
    const mt = tokens(m.label).filter((t) => left.has(t));
    if (!mt.length) continue;
    picks.set(d.id, [m]);
    for (const t of mt) left.delete(t);
  }
  selectGeo(cube, ctx, picks, notes, (id) => { seriesDim ??= id; });
  return { pid: cube.pid, picks, seriesDim, notes, source: "heuristic" };
}

function selectGeo(cube: CubeInfo, ctx: MemberContext, picks: Map<number, CubeMember[]>, notes: string[], asSeries: (id: number) => void) {
  const gd = cube.dimensions.find((d) => d.role === "geography") ?? cube.dimensions.find(isGeo);
  if (!gd) return;
  const { places, geo_scope } = ctx.intent;
  if (places.length) {
    const ms = geoMembers(gd, places);
    if (ms.length) {
      picks.set(gd.id, ms);
      if (ms.length > 1) asSeries(gd.id);
      if (ms.length < places.length) notes.push(`not in this table: ${places.filter((p) => !ms.some((m) => norm(m.label).startsWith(norm(p)))).join(", ")}`);
      return;
    }
    notes.push(`places not in this table: ${places.join(", ")}`);
  }
  if (geo_scope === "by_province" || geo_scope === "by_cma") {
    const ms = geo_scope === "by_province" ? provinceMembers(gd) : cmaMembers(gd);
    if (ms.length > 1) { picks.set(gd.id, ms); asSeries(gd.id); return; }
  }
  picks.set(gd.id, [defaultMember(gd)]);
}

// ---------------------------------------------------------------- LLM selector

/** Candidate members shown to the model for one dimension: default, totals, best token matches, then shallow members. */
export function candidateMembers(d: CubeDimension, ctx: MemberContext, n = 14): CubeMember[] {
  if (d.members.length <= n) return d.members;
  // Long category lists (causes of death, products, industries): show more top-level members so the topic is there.
  if (d.members.length > 40) n = 28;
  const qt = hintTokens(ctx);
  for (const h of [ctx.intent.topic, ctx.intent.requested_statistic ?? "", ...(ctx.intent.compare ?? [])]) for (const t of tokens(h)) qt.add(t);
  const scored = d.members.map((m) => {
    const lt = tokens(m.label);
    const ov = lt.filter((t) => qt.has(t)).length;
    return { m, s: ov ? ov / Math.sqrt(lt.length || 1) - 0.05 * m.depth - (m.terminated ? 0.5 : 0) : -1 };
  });
  const out: CubeMember[] = [];
  const add = (m?: CubeMember) => { if (m && !out.includes(m) && out.length < n) out.push(m); };
  add(defaultMember(d));
  for (const x of scored.filter((x) => x.s > 0).sort((a, b) => b.s - a.s)) add(x.m);
  for (const m of d.members.filter((m) => m.roles.includes("total"))) add(m);
  for (const m of d.members.filter((m) => m.depth <= 1 && !m.terminated)) add(m);
  return out;
}

const MEMBERS_SCHEMA = {
  type: "object", additionalProperties: false, required: ["dims", "series_dim", "reason"],
  properties: {
    dims: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["dim", "members"],
        properties: { dim: { type: "string" }, members: { type: "array", items: { type: "string" } } },
      },
    },
    series_dim: { type: ["string", "null"] },
    reason: { type: "string" },
  },
} as const;

const MEMBERS_SYSTEM = `You choose members (categories) of one Statistics Canada table so the chart answers the query.
For each listed dimension choose member ids ONLY from that dimension's list. Return JSON.
dims[].dim is the dimension id number (the N in "dim N"), and members are member id numbers, never labels.

Rules:
- Pick exactly the measure asked for. Dollars asked (wages, pay, income, price, cost, sales) -> a dollar member, never a count of people or jobs.
  A rate asked -> the rate member. "How many" -> a count.
- Never pick an inverse or residual member (e.g. "Not in the labour force", "Non-...", "All other ...") unless the query asks for it.
- Never pick statistical quality measures (standard error, coefficient of variation, confidence bounds).
- For words the query does not mention, keep the headline: the total / all / both sexes / all ages / seasonally adjusted member
  (the one marked default). Do not narrow to a sub-category the query did not ask for.
- A comparison ("A vs B", several categories) -> pick each compared member in ONE dimension and name it series_dim.
- One member per dimension otherwise. Several members only in series_dim (at most ${MAX_SERIES}).
- Geography is already chosen and is not listed.
series_dim: the dimension id whose members become separate lines, or null.
reason: one short sentence.`;

interface RawMembers { dims: { dim: string; members: string[] }[]; series_dim: string | null; reason: string }

/** Validate the model's choice against the shown candidates; fall back per dimension to the heuristic pick. */
export function validateSelection(raw: RawMembers, cube: CubeInfo, shown: Map<number, CubeMember[]>, base: Selection, ctx: MemberContext):
  { selection: Selection; dropped: string[] } {
  const picks = new Map(base.picks);
  const notes = [...base.notes];
  const dropped: string[] = [];
  // The model sometimes answers with the dimension name ("Type of crop") or "dim 3" instead of the id: map both back.
  const dimId = (x: string | null | undefined): number | undefined => {
    if (x === null || x === undefined) return undefined;
    const t = String(x).trim();
    const n = /^(?:dim\s*)?(\d+)$/i.exec(t);
    if (n && shown.has(Number(n[1]))) return Number(n[1]);
    const f = fold(t.replace(/^dim\s*\d*\s*/i, "").replace(/^"|"$/g, ""));
    return cube.dimensions.find((d) => shown.has(d.id) && fold(d.name) === f)?.id;
  };
  let seriesDim = dimId(raw.series_dim) ?? null;
  const geoSeries = base.seriesDim !== null && isGeoId(cube, base.seriesDim);
  if (geoSeries) seriesDim = null; // several places already vary; keep everything else fixed
  const wantDollars = DOLLARS.test(ctx.intent.requested_statistic ?? "") && !/\b(how many|number of|count)\b/i.test(ctx.q);
  for (const { dim, members } of raw.dims ?? []) {
    const id = dimId(dim);
    const list = id === undefined ? undefined : shown.get(id);
    if (id === undefined || !list) { dropped.push(`dim ${dim}`); continue; }
    let ms: CubeMember[] = [];
    for (const x of members ?? []) {
      const sx = String(x).trim();
      const mid = /^(\d+)(?::|$)/.exec(sx)?.[1];
      const m = list.find((c) => String(c.id) === mid) ?? list.find((c) => fold(c.label) === fold(sx));
      if (!m) { dropped.push(`d${dim}:${x}`); continue; }
      if (!allowed(m.label, ctx.q)) { dropped.push(`d${dim}:${m.id} (${m.label})`); continue; }
      if (wantDollars && HEADCOUNT.test(m.label)) {
        const alt = list.find((c) => DOLLARS.test(c.label) && allowed(c.label, ctx.q));
        if (alt) { dropped.push(`d${dim}:${m.id} headcount`); ms.push(alt); continue; }
      }
      if (!ms.includes(m)) ms.push(m);
    }
    if (!ms.length) continue;
    if (id !== seriesDim) ms = ms.slice(0, 1);
    else ms = ms.slice(0, MAX_SERIES);
    picks.set(id, ms);
  }
  // A comparison the model collapsed to one member: keep the deterministic pairing.
  if (base.seriesDim !== null && !geoSeries && (picks.get(base.seriesDim)?.length ?? 0) < 2 && (base.picks.get(base.seriesDim)?.length ?? 0) >= 2) {
    picks.set(base.seriesDim, base.picks.get(base.seriesDim)!);
    seriesDim = base.seriesDim;
  }
  if (seriesDim !== null && (picks.get(seriesDim)?.length ?? 0) < 2) seriesDim = null;
  return { selection: { pid: cube.pid, picks, seriesDim: geoSeries ? base.seriesDim : seriesDim ?? (geoSeries ? base.seriesDim : null), notes, source: "openai" }, dropped };
}

/** Whether the model can add anything: some non-geography dimension has a real choice. */
const isGeoId = (cube: CubeInfo, id: number | null) => { const d = cube.dimensions.find((x) => x.id === id); return Boolean(d && isGeo(d)); };

/**
 * Whether the model can add anything. False (skip the call) when every non-geography dimension with a choice is either
 * matched by a query word or sits on a strong headline member, every query word is covered, and compared sides are paired.
 */
export function needsModel(cube: CubeInfo, base?: Selection, ctx?: MemberContext): boolean {
  return needsModelWhy(cube, base, ctx) !== null;
}

/** Why the member model is needed (for traces), or null when the heuristic selection is enough. */
export function needsModelWhy(cube: CubeInfo, base?: Selection, ctx?: MemberContext): string | null {
  const choice = cube.dimensions.filter((d) => !isGeo(d) && d.members.length > 1);
  if (!choice.length) return null;
  if (!base || !ctx) return "no base";
  const words = askWords(ctx);
  if (compareSides(ctx) && base.seriesDim === null) return "compare unpaired";
  for (const d of choice) {
    const ms = base.picks.get(d.id) ?? [defaultMember(d)];
    if (ms.some((m) => tokens(m.label).some((t) => words.has(t)))) continue;
    if (!headline(d, ms[0])) return `no headline: ${d.name} = ${ms[0].label}`;
  }
  const u = uncovered(cube, base, ctx);
  return u.length ? `uncovered: ${u.join(", ")}` : null;
}

export async function selectMembers(cube: CubeInfo, ctx: MemberContext, signal?: AbortSignal):
  Promise<{ selection: Selection; usage?: LlmUsage; dropped: string[]; error?: string; why?: string | null }> {
  const base = heuristicSelect(cube, ctx);
  const why = needsModelWhy(cube, base, ctx);
  if (!hasOpenAi() || why === null || process.env.STATCAN_MEMBER_LLM === "0") return { selection: base, dropped: [], why };
  const shown = new Map<number, CubeMember[]>();
  const lines: string[] = [];
  for (const d of cube.dimensions) {
    if (isGeo(d) || d.members.length <= 1) continue;
    const c = candidateMembers(d, ctx);
    const cur = base.picks.get(d.id) ?? [];
    for (const m of cur) if (!c.includes(m)) c.push(m);
    shown.set(d.id, c);
    const def = defaultMember(d);
    lines.push(`dim ${d.id} "${d.name}" (${d.members.length} members):\n${c.map((m) =>
      `  ${m.id}: ${m.label}${m === def ? " [default]" : ""}${m.terminated ? " [discontinued]" : ""}${m.depth ? ` [level ${m.depth}]` : ""}`).join("\n")}`);
  }
  if (!shown.size) return { selection: base, dropped: [] };
  const geo = [...base.picks].filter(([id]) => isGeoId(cube, id))
    .map(([, ms]) => ms.map((m) => m.label).join(", ")).join("; ");
  const reading = [ctx.intent.requested_statistic && `statistic asked: ${ctx.intent.requested_statistic}`,
    ctx.intent.compare && `compare: ${ctx.intent.compare.join(" | ")}`, ctx.intent.member_hints.length && `member words: ${ctx.intent.member_hints.join("; ")}`,
    geo && `geography (fixed): ${geo}`].filter(Boolean).join("\n");
  try {
    const { value, usage } = await chatJson<RawMembers>({
      model: MODELS.members, system: MEMBERS_SYSTEM,
      user: `Query: ${ctx.q}\n${reading}\nTable: ${cube.title} (${cube.pid}, ${cube.frequency ?? ""})\n\n${lines.join("\n")}`,
      schemaName: "members", schema: MEMBERS_SCHEMA, timeoutMs: Number(process.env.STATCAN_MEMBERS_TIMEOUT_MS) || 4000, signal, maxTokens: 200,
      label: "members",
    });
    const v = validateSelection(value, cube, shown, base, ctx);
    return { ...v, usage, why };
  } catch (e) {
    if (signal?.aborted) throw e;
    return { selection: base, dropped: [], error: (e as Error).message, usage: (e as { usage?: LlmUsage }).usage, why };
  }
}

// ---------------------------------------------------------------- spec

export function timeWindow(intent: Intent): TimeWindow {
  const t = intent.time;
  const w: TimeWindow = {};
  if (!t) w.preset = "10Y";
  else {
    if (t.from) w.from = t.from;
    if (t.to) w.to = t.to;
    if (!w.from && !w.to) w.preset = t.preset ?? "10Y";
    else if (t.preset === "max" && !w.from) w.preset = "max";
  }
  // An index base must be inside the window: start at the base when the window would begin later.
  const base = intent.index_base;
  if (base) {
    const presetYears = w.preset && /^(\d+)Y$/.exec(w.preset)?.[1];
    const startYear = w.from ? Number(w.from.slice(0, 4)) : presetYears ? new Date().getUTCFullYear() - Number(presetYears) : w.preset === "max" ? 0 : 9999;
    if (startYear > Number(base.slice(0, 4))) { delete w.preset; w.from = base.slice(0, 4); }
  }
  return w;
}

function layerOf(cube: CubeInfo, sel: Selection): ViewSpec["layers"][number] {
  const dims: Record<string, DimensionSel> = {};
  for (const d of cube.dimensions) {
    const ms = sel.picks.get(d.id) ?? [defaultMember(d)];
    const uniq = ms.filter((m, i) => ms.findIndex((x) => x.id === m.id) === i);
    if (uniq.length === 1 && sel.seriesDim !== d.id) dims[String(d.id)] = { use: "fixed", members: { eq: uniq[0].id } };
    else dims[String(d.id)] = { use: "series", members: uniq.length > 1 ? { in: uniq.map((m) => m.id) } : { eq: uniq[0].id } };
  }
  return { pid: cube.pid, dims };
}

/** One spec over one or more tables (a comparison whose sides live in two tables gets two layers). */
export function buildSpec(cube: CubeInfo, sel: Selection, intent: Intent, more: { cube: CubeInfo; sel: Selection }[] = []): ViewSpec {
  const chart: ChartType = intent.chart_type === "bar" || cube.kind === "snapshot" ? "bar" : "line";
  let transform: Transform = intent.index_base ? "index_first" : intent.transform;
  const all = [cube, ...more.map((x) => x.cube)];
  if (transform === "pct_change_yoy" && all.some((c) => c.frequency && /occasional|census|every 5/i.test(c.frequency))) transform = "level";
  const spec: ViewSpec = { v: 1, layers: [layerOf(cube, sel), ...more.map((x) => layerOf(x.cube, x.sel))], time: timeWindow(intent), transform,
    chart: { type: chart } };
  if (intent.index_base && transform === "index_first") spec.index_base = intent.index_base;
  return spec;
}

// ---------------------------------------------------------------- ask guard

/** Words that name a measure, a statistic or a period rather than a category: the picker and the measure checks own them. */
const GENERIC = new Set(tokens(`total all both level levels value values amount average mean median rate rates percent percentage share estimate
  estimates annual annually monthly quarterly weekly yearly daily seasonally adjusted unadjusted trend people person persons population count
  spend spent spending cost costs price prices expensive cheap big large small most top highest lowest often trends statistic figure figures
  indexed rebased base index growth change changes going up down rising rise rises falling fall falls increase increasing decrease
  decreasing higher lower more less over time trend trending doing look like province provinces provincial territory territories
  city cities cma cmas metro metropolitan region regions regional national canada canadian`));

/** Content words of the request (query + model category hints that repeat query words), stemmed, with synonyms. */
export function askWords(ctx: MemberContext): Set<string> {
  const placeT = new Set(ctx.intent.places.flatMap((p) => tokens(p)));
  const out = new Set<string>();
  for (const t of tokens(ctx.q)) if (!GENERIC.has(t) && !TIME_WORDS.has(t) && !TRANSFORM_WORDS.has(t) && !placeT.has(t) && !/^\d+$/.test(t)) out.add(t);
  return withSynonyms(out, [ctx.q]);
}

/** Raw query words with their alternative tokens (synonyms), for coverage checks. */
function askGroups(ctx: MemberContext): { word: string; alts: Set<string> }[] {
  const words = askWords(ctx);
  const out: { word: string; alts: Set<string> }[] = [];
  for (const w of ctx.q.toLowerCase().split(/[^a-z0-9-]+/).filter(Boolean)) {
    const ts = tokens(w).filter((t) => words.has(t));
    if (!ts.length) continue;
    const alts = new Set(ts);
    const syn = MEMBER_SYNONYMS[w];
    if (syn) for (const t of tokens(syn)) alts.add(t);
    if (ACRONYM[w]) for (const t of tokens(ACRONYM[w])) alts.add(t);
    if (!out.some((g) => [...alts].some((t) => g.alts.has(t)))) out.push({ word: w, alts });
  }
  return out;
}

/** A headline member: an explicit all/total/both label, a total role, or the country. */
function headline(d: CubeDimension, m: CubeMember): boolean {
  return STRONG_DEFAULT.test(m.label) || m.roles.includes("total") || m.roles.includes("country") || PREFER_DEFAULT.some((rx) => rx.test(m.label));
}

/** Query words that neither the table title nor any chosen member says. */
export function uncovered(cube: CubeInfo, sel: Selection, ctx: MemberContext): string[] {
  const have = new Set(tokens(cube.title));
  for (const ms of sel.picks.values()) for (const m of ms) for (const t of tokens(m.label)) have.add(t);
  if (sel.seriesDim !== null) for (const t of tokens(cube.dimensions.find((d) => d.id === sel.seriesDim)?.name ?? "")) have.add(t);
  return askGroups(ctx).filter((g) => ![...g.alts].some((t) => have.has(t))).map((g) => g.word);
}

/**
 * What the request asks for that this selection does not show: named places, a province or city breakdown, compared
 * sides, and specific categories. A table that lacks the requested product never renders its default product instead.
 * Empty list = the selection answers the ask.
 */
export function checkAsk(cube: CubeInfo, sel: Selection, ctx: MemberContext): string[] {
  const out: string[] = [];
  const { places, geo_scope } = ctx.intent;
  const gd = cube.dimensions.find((d) => d.role === "geography") ?? cube.dimensions.find(isGeo);
  const geoPicks = gd ? sel.picks.get(gd.id) ?? [defaultMember(gd)] : [];
  const askPlaces = places.filter((p) => norm(p) !== "canada");
  if (askPlaces.length) {
    const miss = askPlaces.filter((p) => !geoPicks.some((m) => { const l = norm(m.label); const n = norm(p); return l === n || l.startsWith(`${n},`) || l.startsWith(`${n} (`) || new RegExp(`(?<![a-z0-9])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`).test(l); }));
    if (miss.length) out.push(`place not in this table: ${miss.join(", ")}`);
  } else if ((geo_scope === "by_province" || geo_scope === "by_cma") && geoPicks.length < 2) {
    out.push(`no ${geo_scope === "by_province" ? "province" : "city"} breakdown`);
  }
  const sides = compareSides(ctx);
  if (sides) {
    const shown = [...sel.picks].filter(([id]) => !isGeoId(cube, id)).flatMap(([, ms]) => ms.map((m) => new Set(tokens(m.label))));
    const miss = sides.filter((s) => {
      const st = tokens(s).filter((t) => !GENERIC.has(t));
      return st.length > 0 && !shown.some((lt) => st.some((t) => lt.has(t)));
    });
    if (miss.length) out.push(`compared side not in this selection: ${miss.join(", ")}`);
  }
  const words = askWords(ctx);
  const left = uncovered(cube, sel, ctx);
  if (left.length) {
    for (const d of cube.dimensions) {
      if (isGeo(d) || d.members.length < 2) continue;
      const ms = sel.picks.get(d.id) ?? [defaultMember(d)];
      const def = defaultMember(d);
      const onDefault = ms.length === 1 && ms[0].id === def.id;
      if (!onDefault || tokens(def.label).some((t) => words.has(t))) continue;
      // A product or category list without a headline member: its default is just the first item, not an answer.
      if (d.members.length >= 6 && !d.members.some((m) => m.depth === 0 && headline(d, m))) {
        out.push(`requested item not in ${d.name}: ${left.join(", ")} (default would be "${def.label}")`);
        continue;
      }
      // The requested category exists in this dimension but the selection left it on the total.
      const hit = left.filter((w) => d.members.some((m) => !m.terminated && tokens(m.label).some((t) => tokens(w).includes(t) || MEMBER_SYNONYMS[w] && tokens(MEMBER_SYNONYMS[w]).includes(t))));
      if (hit.length) out.push(`requested category not selected in ${d.name}: ${hit.join(", ")}`);
    }
  }
  return out;
}

/**
 * Constraint-keeping repair for an empty or failed view: keep geography, the compared series, the unit-carrying
 * (measure) dimension and every member a query word asked for; reset only the other dimensions to their headline.
 */
export function relaxSelection(cube: CubeInfo, sel: Selection, ctx: MemberContext): Selection {
  const words = askWords(ctx);
  for (const s of compareSides(ctx) ?? []) for (const t of tokens(s)) words.add(t);
  const picks = new Map<number, CubeMember[]>();
  for (const d of cube.dimensions) {
    const ms = sel.picks.get(d.id);
    if (!ms) continue;
    if (isGeo(d) || d.id === sel.seriesDim || d.carries_unit || ms.some((m) => tokens(m.label).some((t) => words.has(t)))) picks.set(d.id, ms);
  }
  return { ...sel, picks, notes: [...sel.notes] };
}

/** Headline reset: keep geography, the compared series and the unit-carrying dimension; every other dimension on its headline. */
export function headlineSelection(cube: CubeInfo, sel: Selection): Selection {
  const picks = new Map<number, CubeMember[]>();
  for (const d of cube.dimensions) {
    const ms = sel.picks.get(d.id);
    if (ms && (isGeo(d) || d.id === sel.seriesDim || d.carries_unit)) picks.set(d.id, ms);
  }
  return { ...sel, picks, notes: [...sel.notes] };
}

/**
 * Sibling members for a stale series in a current table (a discontinued series next to its live successor, e.g. one
 * "production" series that stopped while "sold off farms" continues). The dimension is a single fixed non-geography
 * member; siblings share a content word with it and are not flagged discontinued. The caller probes them in one view and
 * keeps one only when it is current, has the same unit, and still passes the ask guard.
 */
export function freshSiblings(cube: CubeInfo, sel: Selection, max = 5): { dim: number; current: CubeMember; siblings: CubeMember[] } | undefined {
  let best: { dim: number; current: CubeMember; siblings: CubeMember[] } | undefined;
  for (const d of cube.dimensions) {
    if (isGeo(d) || d.members.length < 2 || d.id === sel.seriesDim) continue;
    const ms = sel.picks.get(d.id) ?? [defaultMember(d)];
    if (ms.length !== 1) continue;
    const cur = ms[0];
    const words = new Set(tokens(cur.label).filter((t) => !GENERIC.has(t)));
    if (!words.size) continue;
    const sib = d.members.filter((m) => m.id !== cur.id && !m.terminated && tokens(m.label).some((t) => words.has(t)))
      .sort((a, b) => Math.abs(a.depth - cur.depth) - Math.abs(b.depth - cur.depth)).slice(0, max);
    if (sib.length && (!best || sib.length > best.siblings.length)) best = { dim: d.id, current: cur, siblings: sib };
  }
  return best;
}

/**
 * Category repair: a dimension left on its headline while a requested word names one of its live members gets that
 * member. Returns undefined when nothing changes.
 */
export function repairAsk(cube: CubeInfo, sel: Selection, ctx: MemberContext): Selection | undefined {
  const left = uncovered(cube, sel, ctx);
  if (!left.length) return undefined;
  const picks = new Map(sel.picks);
  const titleT = new Set(tokens(cube.title));
  let changed = false;
  for (const w of left) {
    const alts = new Set(tokens(w));
    const syn = MEMBER_SYNONYMS[w];
    if (syn) for (const t of tokens(syn)) alts.add(t);
    let best: { s: number; d: CubeDimension; m: CubeMember } | undefined;
    for (const d of cube.dimensions) {
      if (isGeo(d) || d.id === sel.seriesDim || d.members.length < 2) continue;
      const ms = picks.get(d.id) ?? [defaultMember(d)];
      if (ms.length !== 1 || ms[0].id !== defaultMember(d).id) continue;
      const live = { ...d, members: d.members.filter((m) => !m.terminated) };
      const b = bestMember(live, alts, titleT, ctx.q);
      if (b && b.score > 0 && (!best || b.score > best.s)) best = { s: b.score, d, m: b.m };
    }
    if (best) { picks.set(best.d.id, [best.m]); changed = true; }
  }
  return changed ? { ...sel, picks, notes: [...sel.notes, `repaired: ${left.join(", ")}`] } : undefined;
}

/** Ask issues that no member choice can fix in this table: a missing place or breakdown, or a missing product. */
export const hardIssue = (s: string) => /^(place not in|no (province|city) breakdown|requested item not in)/.test(s);

/** Selection read back from a single-layer spec (to re-check a pruned or repaired spec). */
export function selectionFromSpec(cube: CubeInfo, spec: ViewSpec, base: Selection): Selection {
  const layer = spec.layers.find((l) => l.pid === cube.pid);
  if (!layer) return base;
  const picks = new Map<number, CubeMember[]>();
  let seriesDim: number | null = null;
  for (const d of cube.dimensions) {
    const sel = layer.dims[String(d.id)];
    if (!sel) continue;
    const m = sel.members as { eq?: number | string; in?: (number | string)[] };
    const ids = m.in ?? (m.eq !== undefined ? [m.eq] : []);
    const ms = ids.map((id) => d.members.find((x) => x.id === Number(id))).filter((x): x is CubeMember => Boolean(x));
    if (ms.length) picks.set(d.id, ms);
    if (sel.use === "series" && ms.length > 1) seriesDim = d.id;
  }
  return { ...base, picks, seriesDim };
}

/** Vector route: every dimension fixed to the vector's coordinate. */
export function specFromCoordinate(cube: CubeInfo, members: Record<string, number>): ViewSpec {
  const dims: Record<string, DimensionSel> = {};
  for (const d of cube.dimensions) {
    const id = members[String(d.id)];
    dims[String(d.id)] = { use: "fixed", members: { eq: id ?? defaultMember(d).id } };
  }
  return { v: 1, layers: [{ pid: cube.pid, dims }], time: { preset: "10Y" }, transform: "level", chart: { type: cube.kind === "snapshot" ? "bar" : "line" } };
}

/** Short human label for the members chosen (steps and alternative labels). */
export function describeSelection(cube: CubeInfo, sel: Selection): string {
  return cube.dimensions.map((d) => {
    const ms = sel.picks.get(d.id);
    return ms ? `${d.name}: ${ms.map((m) => m.label).slice(0, 4).join(", ")}${ms.length > 4 ? ` +${ms.length - 4}` : ""}` : "";
  }).filter(Boolean).join("; ");
}

export { TRANSFORM_WORDS };

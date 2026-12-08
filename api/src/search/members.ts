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
import { acronym, monthsBefore, TIME_ASK, type Intent } from "./intent.ts";
import { chatJson, hasOpenAi, llmErrorCode, MODELS, type LlmUsage } from "./openai.ts";
import { PROVINCES } from "./places.ts";
import { TIME_WORDS, TRANSFORM_WORDS } from "./hybrid.ts";
import { fold, tokens } from "./text.ts";
import type { Coord } from "./memindex.ts";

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

/** U2D: a label that names a total in any position ("Total cases", "Farm debt outstanding, total"). */
const TOTALISH = /^total\b|,\s*total\b|\btotal$/i;
/** U2D: a dimension whose members are periods within a year (quarters or months). */
const PERIOD = /^(q[1-4]|(first|second|third|fourth) quarter|january|february|march|april|may|june|july|august|september|october|november|december)$/i;
/** U2D: a cumulative statistic ("Year to date data"): with the last period it is the full-year figure. */
const CUMULATIVE = /year[- ]to[- ]date|cumulative/i;

/** U2D: the cube a dimension belongs to (some headline rules need the other dimensions). Filled by `bind`. */
const CUBE_OF = new WeakMap<CubeDimension, CubeInfo>();
export function bind(cube: CubeInfo): void { for (const d of cube.dimensions) if (CUBE_OF.get(d) !== cube) CUBE_OF.set(d, cube); }

const isPeriodDim = (d: CubeDimension) => {
  const live = d.members.filter((m) => !m.terminated);
  return live.length >= 2 && live.every((m) => PERIOD.test(m.label.trim()));
};

/** Headline member: the country, else a top-level total ("Total, all ...", "Both sexes", "All ages"), else the published default. */
export function defaultMember(d: CubeDimension): CubeMember {
  const ms = d.members;
  if (isGeo(d)) {
    const c = ms.find((m) => m.roles.includes("country")) ?? ms.find((m) => /^canada\b/i.test(m.label) && m.depth === 0);
    if (c) return c;
  }
  const live = ms.filter((m) => !m.terminated && allowed(m.label, ""));
  const top = live.filter((m) => m.depth === 0);
  // U2D: periods within a year next to a cumulative statistic: the last period of the cumulative series is the full
  // year ("Year to date" at Q4 = annual), never the first quarter.
  const cube = CUBE_OF.get(d);
  if (cube) {
    const cum = cube.dimensions.some((x) => x !== d && x.members.some((m) => !m.terminated && CUMULATIVE.test(m.label)));
    if (cum && isPeriodDim(d)) return live[live.length - 1] ?? ms[ms.length - 1];
    if (cube.dimensions.some((x) => x !== d && isPeriodDim(x))) { const c = live.find((m) => CUMULATIVE.test(m.label)); if (c) return c; }
  }
  // U2D: a total that is not the first root but has children ("Total cleared" = cleared by charge + otherwise, next to
  // "Actual incidents") is a sub-total of one measure, not the headline: the first root keeps the default bonus.
  const hasKids = (m: CubeMember) => ms.some((x) => x.parent_id === m.id);
  const sub = (m: CubeMember) => top.length >= 2 && m !== top[0] && !STRONG_DEFAULT.test(m.label) && m.roles.includes("total") && hasKids(m);
  const pub = ms.find((m) => m.id === d.default_member_id);
  const defId = pub && sub(pub) && top[0] ? top[0].id : d.default_member_id;
  // Score top-level members: an explicit "all/both/total, all" label beats the published default, which beats a
  // bare total role ("Total, one-parent households" is a sub-total, not the headline).
  const rank = (m: CubeMember) => (STRONG_DEFAULT.test(m.label) ? 4 : 0) + (m.id === defId ? 2 : 0) +
    (m.roles.includes("total") && !sub(m) ? 1 : 0) + (PREFER_DEFAULT.some((rx) => rx.test(m.label)) || TOTALISH.test(m.label) ? 1 : 0);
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
    // A top-level total that only repeats the title ("Milk production, total") is still a fine headline pick. U2D: so is
    // a shallow total-like label the title word names ("cases" in a cases-and-charges table -> "Total cases").
    const titleTotal = !ov.length && m.depth <= 1 && (m.roles.includes("total") || TOTALISH.test(m.label)) && [...lt].some((t) => qt.has(t));
    if (!ov.length && !titleTotal) continue;
    let s = (titleTotal ? 0.3 : ov.length / Math.sqrt(lt.size)) - (m.terminated ? 0.5 : 0) - 0.05 * m.depth;
    if (!titleTotal && TOTALISH.test(m.label)) s += 0.01; // tie: "Total cases" over "Single-charge cases"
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
  /** U2C: matched member coordinates per candidate table (member index), carried from retrieval into member selection. */
  coords?: Map<string, Coord[]>;
  /** U2C M1: deterministic members only (no model call). */
  noLlm?: boolean;
}

/** Query-matched coordinates of one table, by dimension (live members first). */
export function coordMembers(cube: CubeInfo, ctx: MemberContext): Map<number, CubeMember[]> {
  const out = new Map<number, CubeMember[]>();
  for (const c of ctx.coords?.get(cube.pid) ?? []) {
    const d = cube.dimensions.find((x) => x.id === c.dimId);
    const m = d?.members.find((x) => x.id === c.memberId);
    if (!d || !m || isGeo(d) || !allowed(m.label, ctx.q)) continue;
    const l = out.get(d.id) ?? [];
    if (!l.includes(m)) l.push(m);
    out.set(d.id, l);
  }
  return out;
}

/** Plain words for official member labels (StatCan uses ICD and survey terms). Keys and values are raw words. */
const MEMBER_SYNONYMS: Record<string, string> = {
  cancer: "malignant neoplasms", cancers: "malignant neoplasms", tumour: "neoplasms", tumor: "neoplasms",
  "heart": "heart diseases", stroke: "cerebrovascular diseases", suicide: "intentional self-harm", overdose: "poisoning",
  flu: "influenza", diabetes: "diabetes mellitus", dementia: "alzheimer", covid: "covid-19",
  pay: "wages", salary: "wages", salaries: "wages", jobs: "employment", jobless: "unemployment",
  petrol: "gasoline", dairy: "milk",
  // Verbs of farm and factory output name the production measure.
  grown: "production", grow: "production", grew: "production", harvested: "production", produced: "production",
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

export function compareSides(ctx: MemberContext): string[] | null {
  const sides = ctx.intent.compare;
  if (!sides || sides.length < 2 || ctx.intent.places.length >= 2) return null;
  return sides;
}

/** U2D: common country short forms inside a compared side ("trips to the US vs overseas"). */
const SHORT_PLACE: Record<string, string> = { us: "united states", usa: "united states", uk: "united kingdom", eu: "european union" };

/** True when every named place is itself one of the compared sides (or none is named): the sides may sit on geography. */
export function placesAreSides(ctx: MemberContext, sides: string[]): boolean {
  const st = sides.map(sideTokens);
  return ctx.intent.places.every((p) => { const pt = sideTokens(p); return [...pt].length > 0 && st.some((s) => [...pt].every((t) => s.has(t))); });
}

/** Tokens of one compared side, with acronym and country short-form expansions. */
export function sideTokens(s: string): Set<string> {
  const t = new Set(tokens(s));
  for (const raw of s.toLowerCase().split(/[^a-z0-9.&]+/).filter(Boolean)) {
    const w = raw.replace(/\./g, "");
    const x = SHORT_PLACE[w] ?? acronym(w);
    if (x) for (const y of tokens(x)) t.add(y);
  }
  return t;
}

/**
 * U2D: the words that tell compared sides apart ("chicken production" vs "turkey production" -> chicken / turkey).
 * Generic measure words and words another side also says do not count; a side left with none keeps its own words.
 */
export function distinctSides(sides: string[], extraCommon: Set<string> = new Set()): Set<string>[] {
  const all = sides.map((s) => new Set([...sideTokens(s)].filter((t) => !GENERIC.has(t))));
  return all.map((st, i) => {
    const own = new Set([...st].filter((t) => !extraCommon.has(t) && !all.some((o, j) => j !== i && o.has(t))));
    return own.size ? own : st;
  });
}

/** U2D: dimension named by "by X" / "classified by X" / "broken down by X" (a breakdown ask), with its breakdown members. */
function breakdown(cube: CubeInfo, ctx: MemberContext, picks: Map<number, CubeMember[]>): { d: CubeDimension; ms: CubeMember[] } | undefined {
  const lq = fold(ctx.q).toLowerCase();
  const words = new Set<string>();
  for (const m of lq.matchAll(/\bby\s+((?:[a-z][a-z'-]*\s*){1,3})/g))
    for (const t of tokens(m[1]).slice(0, 3)) if (!GENERIC.has(t) && !TIME_WORDS.has(t)) words.add(t);
  if (!words.size) return undefined;
  let best: { n: number; d: CubeDimension } | undefined;
  for (const d of cube.dimensions) {
    if (isGeo(d) || picks.has(d.id) || d.members.length < 3) continue;
    const n = tokens(d.name).filter((t) => !GENERIC.has(t) && words.has(t)).length;
    if (n && (!best || n > best.n)) best = { n, d };
  }
  if (!best) return undefined;
  const d = best.d;
  const def = defaultMember(d);
  const live = d.members.filter((m) => !m.terminated && allowed(m.label, ctx.q));
  let ms = live.filter((m) => m.parent_id === def.id);
  if (ms.length < 2) ms = live.filter((m) => m.depth === 0 && m.id !== def.id && !m.roles.includes("total") && !TOTALISH.test(m.label));
  return ms.length >= 2 ? { d, ms: ms.slice(0, MAX_SERIES) } : undefined;
}

/** Deterministic selection (offline path and LLM fallback). `defaults` = keep only geography and compared sides. */
export function heuristicSelect(cube: CubeInfo, ctx: MemberContext, defaults = false): Selection {
  bind(cube);
  const picks = new Map<number, CubeMember[]>();
  const notes: string[] = [];
  let seriesDim: number | null = null;
  const qt = hintTokens(ctx);
  const titleT = new Set(tokens(cube.title));
  const sides = compareSides(ctx);
  if (sides) {
    let best: { s: number; d: CubeDimension; ms: CubeMember[] } | undefined;
    // U2D: pair on the words that tell the sides apart; a geography-named dimension can hold the sides too ("US vs
    // overseas") when the query names no place.
    const st = distinctSides(sides);
    for (const d of cube.dimensions) {
      if (isGeo(d) && !placesAreSides(ctx, sides)) continue;
      const ps = st.map((s) => bestMember(d, s, new Set(), ctx.q));
      if (ps.every(Boolean) && new Set(ps.map((p) => p!.m.id)).size === ps.length) {
        const s = ps.reduce((a, p) => a + p!.score, 0) - (isGeo(d) ? 0.01 : 0);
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
  // U2D: "Farm debt, classified by lender" -> the lender dimension is the series (a full breakdown, not one category).
  const { places, geo_scope } = ctx.intent;
  if (seriesDim === null && !defaults && places.length <= 1 && geo_scope !== "by_province" && geo_scope !== "by_cma") {
    const b = breakdown(cube, ctx, picks);
    if (b) { picks.set(b.d.id, b.ms); seriesDim = b.d.id; notes.push(`breakdown by ${b.d.name}`); }
  }
  selectGeo(cube, ctx, picks, notes, (id) => { seriesDim ??= id; });
  return { pid: cube.pid, picks, seriesDim, notes, source: "heuristic" };
}

function selectGeo(cube: CubeInfo, ctx: MemberContext, picks: Map<number, CubeMember[]>, notes: string[], asSeries: (id: number) => void) {
  const gd = cube.dimensions.find((d) => d.role === "geography") ?? cube.dimensions.find(isGeo);
  if (!gd) return;
  if (picks.has(gd.id)) return; // U2D: compared sides already bound on this dimension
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
export function candidateMembers(d: CubeDimension, ctx: MemberContext, n = 14, matched: CubeMember[] = []): CubeMember[] {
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
  for (const m of matched) add(m);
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
- Pick the exact statistic named: "cases" -> total cases (not charges); a count of incidents -> the incidents member, not a
  cleared or charged sub-measure; the full period (annual, or year-to-date at the last quarter), never one quarter alone.
- A growth, % change or year-over-year request: pick the LEVEL member (dollars, chained dollars, count, index); the chart
  computes the change. Never pick a member that is already a percentage change or growth rate.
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
  const wantDollars = DOLLARS.test(ctx.intent.requested_statistic ?? "") && !/\b(how many|number of|count)\b/i.test(ctx.q) && !TIME_ASK.test(ctx.q);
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
  bind(cube);
  const choice = cube.dimensions.filter((d) => !isGeo(d) && d.members.length > 1);
  if (!choice.length) return null;
  if (!base || !ctx) return "no base";
  const words = askWords(ctx);
  if (compareSides(ctx) && base.seriesDim === null) return "compare unpaired";
  for (const d of choice) {
    const ms = base.picks.get(d.id) ?? [defaultMember(d)];
    if (d.id === base.seriesDim && ms.length >= 2) continue; // U2D: a paired comparison or a "by X" breakdown
    if (ms.some((m) => tokens(m.label).some((t) => words.has(t)))) continue;
    if (!headline(d, ms[0])) return `no headline: ${d.name} = ${ms[0].label}`;
  }
  const u = uncovered(cube, base, ctx);
  if (u.length) return `uncovered: ${u.join(", ")}`;
  // A query-matched member (member words or a compared side) that the heuristic left out.
  const strong = new Set([...ctx.intent.member_hints, ...(compareSides(ctx) ?? [])].map((x) => x.toLowerCase().trim()));
  for (const c of ctx.coords?.get(cube.pid) ?? []) {
    if (!strong.has(c.phrase.toLowerCase().trim()) || c.terminated || c.total) continue;
    const d = cube.dimensions.find((x) => x.id === c.dimId);
    if (!d || isGeo(d)) continue;
    const ms = base.picks.get(d.id) ?? [defaultMember(d)];
    if (!ms.some((m) => m.id === c.memberId)) return `query match not selected: ${d.name} = ${c.label}`;
  }
  return null;
}

/**
 * U2E binding: the heuristic selection with the pick_and_bind member picks laid over it. Each pick is a shown coordinate
 * of this table; validateSelection applies the same guards as the members call (allowed labels, dollars over headcount,
 * comparison pairing). A dimension with two or more picks becomes the series dimension.
 */
export function bindSelection(cube: CubeInfo, ctx: MemberContext, picks: Map<number, number[]>): { selection: Selection; dropped: string[] } {
  bind(cube);
  const base = heuristicSelect(cube, ctx);
  if (!picks.size) return { selection: base, dropped: [] };
  const shown = new Map<number, CubeMember[]>();
  const lexDrop: string[] = [];
  picks = new Map([...picks].filter(([dimId, ids]) => {
    const why = unaskedPick(cube, ctx, base, dimId, ids);
    if (why) lexDrop.push(why);
    return !why;
  }));
  for (const [dimId, ids] of picks) {
    const d = cube.dimensions.find((x) => x.id === dimId);
    if (!d || isGeo(d)) continue;
    const ms = ids.map((id) => d.members.find((m) => m.id === id)).filter((m): m is CubeMember => Boolean(m));
    for (const m of base.picks.get(d.id) ?? []) if (!ms.includes(m)) ms.push(m);
    shown.set(d.id, ms);
  }
  const multi = [...picks].filter(([id, ms]) => ms.length >= 2 && shown.has(id)).map(([id]) => id);
  const raw = { dims: [...picks].filter(([id]) => shown.has(id)).map(([id, ms]) => ({ dim: String(id), members: ms.map(String) })),
    series_dim: multi.length ? String(multi[0]) : null, reason: "pick_and_bind" };
  if (!raw.dims.length) return { selection: base, dropped: lexDrop };
  const v = validateSelection(raw, cube, shown, base, ctx);
  return { selection: { ...v.selection, source: "openai" }, dropped: [...lexDrop, ...v.dropped] };
}

/**
 * U2E lexical guard on one dimension of the pick_and_bind member picks. The picks give way to the rule selection when
 * none of the picked labels shares a query word that the table title does not already say, and either the dimension
 * has a headline (total) member or the rule selection found a member that does share such a word. So a broad query
 * keeps the total ("housing" never narrows to "Private housing"), and a named measure beats a guessed one.
 * Returns the reason for the trace, or null to keep the picks. STATCAN_BIND_LEXGUARD=0 turns it off.
 */
export function unaskedPick(cube: CubeInfo, ctx: MemberContext, base: Selection, dimId: number, ids: number[]): string | null {
  if (process.env.STATCAN_BIND_LEXGUARD === "0") return null;
  const d = cube.dimensions.find((x) => x.id === dimId);
  if (!d || isGeo(d)) return null;
  const titleT = new Set(tokens(cube.title));
  const words = new Set([...askWords(ctx)].filter((t) => !titleT.has(t)));
  const says = (m: CubeMember) => tokens(m.label).some((t) => words.has(t));
  const ms = ids.map((id) => d.members.find((m) => m.id === id)).filter((m): m is CubeMember => Boolean(m));
  if (!ms.length || ms.some(says)) return null;
  const def = defaultMember(d);
  const ruleSays = (base.picks.get(d.id) ?? []).some(says);
  if (!headline(d, def) && !ruleSays) return null;
  if (ms.every((m) => m.id === def.id)) return null;
  return `unasked pick ${d.name}=${ms.map((m) => m.label).join("+")}`;
}

/**
 * U2E: whether the bound selection still needs the members call: a required member was not among the carried
 * coordinates. True for an unpaired comparison, a query word no picked member or title covers, or a strong query match
 * the binding left out on a dimension the model did not bind. A non-headline member the model chose is its decision.
 */
export function secondCallWhy(cube: CubeInfo, sel: Selection, ctx: MemberContext, boundDims: Set<number>): string | null {
  const why = needsModelWhy(cube, sel, ctx);
  if (!why || why.startsWith("no headline") || why === "no base") return null;
  if (why.startsWith("query match not selected")) {
    const name = why.slice("query match not selected: ".length).split(" = ")[0];
    const d = cube.dimensions.find((x) => x.name === name);
    if (d && boundDims.has(d.id)) return null;
  }
  return why;
}

/**
 * Member selection for one table. `opts.base` starts from an existing selection (U2E: the pick_and_bind binding) and
 * `opts.why` forces the model call with that reason; otherwise the heuristic selection and needsModelWhy decide.
 */
export async function selectMembers(cube: CubeInfo, ctx: MemberContext, signal?: AbortSignal, opts: { base?: Selection; why?: string } = {}):
  Promise<{ selection: Selection; usage?: LlmUsage; dropped: string[]; error?: string; why?: string | null }> {
  bind(cube);
  const base = opts.base ?? heuristicSelect(cube, ctx);
  const why = opts.why ?? needsModelWhy(cube, base, ctx);
  if (!hasOpenAi() || why === null || process.env.STATCAN_MEMBER_LLM === "0" || ctx.noLlm) return { selection: base, dropped: [], why };
  const shown = new Map<number, CubeMember[]>();
  const lines: string[] = [];
  const matched = coordMembers(cube, ctx);
  for (const d of cube.dimensions) {
    if (isGeo(d) || d.members.length <= 1) continue;
    const mm = matched.get(d.id) ?? [];
    const c = candidateMembers(d, ctx, 14, mm);
    const cur = base.picks.get(d.id) ?? [];
    for (const m of cur) if (!c.includes(m)) c.push(m);
    shown.set(d.id, c);
    const def = defaultMember(d);
    lines.push(`dim ${d.id} "${d.name}" (${d.members.length} members):\n${c.map((m) =>
      `  ${m.id}: ${m.label}${m === def ? " [default]" : ""}${mm.includes(m) ? " [query match]" : ""}${m.terminated ? " [discontinued]" : ""}${m.depth ? ` [level ${m.depth}]` : ""}`).join("\n")}`);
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
      user: `Query: ${ctx.q}\n${reading}\nTable: ${cube.title} (${cube.frequency ?? ""})\n\n${lines.join("\n")}`,
      schemaName: "members", schema: MEMBERS_SCHEMA, timeoutMs: Number(process.env.STATCAN_MEMBERS_TIMEOUT_MS) || 4000, signal, maxTokens: 200,
      label: "members",
    });
    const v = validateSelection(value, cube, shown, base, ctx);
    return { ...v, usage, why };
  } catch (e) {
    if (signal?.aborted) throw e;
    return { selection: base, dropped: [], error: llmErrorCode(e), usage: (e as { usage?: LlmUsage }).usage, why };
  }
}

// ---------------------------------------------------------------- spec

/** Months in one observation of a table's frequency: quarterly 3, semi-annual 6, annual or multi-year 12, else 1. Never
 * more than 12: wds_normalize.period() reads a YYYY reference as one calendar year for every frequency, so an "every 2
 * years" table still reports one-year observations. */
function periodMonths(frequency: string | null): number {
  const f = (frequency ?? "").toLowerCase();
  if (/semi|biannual|half/.test(f)) return 6;
  if (/quarter/.test(f)) return 3;
  if (/annual|yearly|every \d+ years?/.test(f)) return 12;
  return 1;
}

/**
 * Start of a table's latest period, as "YYYY-MM". period_max is the END of the last period (a quarter ending 2026-09-30
 * started 2026-07), while view.ts filters by period START, so a window counted back from the end would miss a period.
 * A date that is not a month end (already a start, or daily data) is kept as is.
 */
export function latestPeriodStart(cube: Pick<CubeInfo, "period_max" | "frequency">): string | undefined {
  const d = cube.period_max;
  if (!d || !/^\d{4}-\d{2}/.test(d)) return undefined;
  const y = Number(d.slice(0, 4)), m = Number(d.slice(5, 7)), day = Number(d.slice(8, 10));
  const monthEnd = day > 0 && day === new Date(Date.UTC(y, m, 0)).getUTCDate();
  return monthsBefore(d, monthEnd ? periodMonths(cube.frequency) - 1 : 0);
}

/** The view window. A relative `ago` start counts back from `latest` (the start of the table's latest period); the wall
 * clock is used only when the table has no period_max. */
export function timeWindow(intent: Intent, latest?: string | null): TimeWindow {
  const t = intent.time;
  const w: TimeWindow = {};
  if (!t) w.preset = "10Y";
  else {
    if (t.ago) w.from = monthsBefore(latest || new Date().toISOString().slice(0, 10), t.ago);
    else if (t.from) w.from = t.from;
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
  bind(cube);
  const dims: Record<string, DimensionSel> = {};
  for (const d of cube.dimensions) {
    const ms = sel.picks.get(d.id) ?? [defaultMember(d)];
    const uniq = ms.filter((m, i) => ms.findIndex((x) => x.id === m.id) === i);
    if (uniq.length === 1 && sel.seriesDim !== d.id) dims[String(d.id)] = { use: "fixed", members: { eq: uniq[0].id } };
    else dims[String(d.id)] = { use: "series", members: uniq.length > 1 ? { in: uniq.map((m) => m.id) } : { eq: uniq[0].id } };
  }
  return { pid: cube.pid, dims };
}

/** A member (or unit) that already expresses a change or growth rate. */
export const CHANGE = /percent(age)? change|% change|per cent change|growth rate|rate of (change|growth)|change from|(year|month|quarter|period)[- ]over[- ](year|month|quarter|period)|\bchange\b.*\bprevious\b/i;
const unchange = (l: string) => l.replace(CHANGE, " ").replace(/\(\s*\)|,\s*$|^\s*,/g, " ").replace(/\s+/g, " ").trim().toLowerCase();

/**
 * U2D double-transform guard: under a growth or index transform, a picked (or default) member that is already a change
 * moves to its level sibling (same label without the change words, else the dimension default, else any level member).
 * Returns null when some dimension has no level member (the caller then plots the published change as is).
 */
export function levelGuard(cube: CubeInfo, sel: Selection): Selection | null {
  bind(cube);
  let picks: Map<number, CubeMember[]> | undefined;
  for (const d of cube.dimensions) {
    const ms = sel.picks.get(d.id) ?? [defaultMember(d)];
    if (!ms.some((m) => CHANGE.test(m.label))) continue;
    const live = d.members.filter((m) => !m.terminated && !CHANGE.test(m.label));
    if (!live.length) return null;
    const out = ms.map((m) => {
      if (!CHANGE.test(m.label)) return m;
      const want = unchange(m.label);
      const def = defaultMember(d);
      return live.find((x) => x.label.trim().toLowerCase() === want) ?? live.find((x) => want && x.label.toLowerCase().startsWith(want))
        ?? (CHANGE.test(def.label) ? undefined : def) ?? live[0];
    });
    picks ??= new Map(sel.picks);
    picks.set(d.id, out.filter((m, i) => out.findIndex((x) => x.id === m.id) === i));
  }
  return picks ? { ...sel, picks, notes: [...sel.notes, "level member under growth transform"] } : sel;
}

/** One spec over one or more tables (a comparison whose sides live in two tables gets two layers). */
export function buildSpec(cube: CubeInfo, sel: Selection, intent: Intent, more: { cube: CubeInfo; sel: Selection }[] = []): ViewSpec {
  let transform: Transform = intent.index_base ? "index_first" : intent.transform;
  const all = [cube, ...more.map((x) => x.cube)];
  if (transform === "pct_change_yoy" && all.some((c) => c.frequency && /occasional|census|every 5/i.test(c.frequency))) transform = "level";
  if (transform !== "level" && transform !== "share_of_x") {
    const g = levelGuard(cube, sel);
    const gm = more.map((x) => ({ ...x, sel: levelGuard(x.cube, x.sel) }));
    if (g && gm.every((x) => x.sel)) { sel = g; more = gm as { cube: CubeInfo; sel: Selection }[]; }
    else transform = "level";
  }
  // A change over a window is one value per series: it is drawn as bars.
  const chart: ChartType = intent.chart_type === "bar" || cube.kind === "snapshot" || transform === "pct_change_window" ? "bar" : "line";
  const spec: ViewSpec = { v: 1, layers: [layerOf(cube, sel), ...more.map((x) => layerOf(x.cube, x.sel))], time: timeWindow(intent, all.map((c) => latestPeriodStart(c) ?? "").sort().at(-1)), transform,
    chart: { type: chart } };
  if (intent.index_base && transform === "index_first") spec.index_base = intent.index_base;
  return spec;
}

// ---------------------------------------------------------------- ask guard

/** Words that name a measure, a statistic or a period rather than a category: the picker and the measure checks own them. */
export const GENERIC = new Set(tokens(`total all both level levels value values amount average mean median rate rates percent percentage share estimate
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
    { const x = acronym(w); if (x) for (const t of tokens(x)) alts.add(t); }
    if (!out.some((g) => [...alts].some((t) => g.alts.has(t)))) out.push({ word: w, alts });
  }
  return out;
}

/** A headline member: an explicit all/total/both label, a total role, or the country. */
function headline(d: CubeDimension, m: CubeMember): boolean {
  return STRONG_DEFAULT.test(m.label) || TOTALISH.test(m.label) || m.roles.includes("total") || m.roles.includes("country") || PREFER_DEFAULT.some((rx) => rx.test(m.label));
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
  bind(cube);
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
    // U2D: each side needs its own distinct words on a picked member (any dimension, geography included).
    const geoOk = placesAreSides(ctx, sides);
    const shown = [...sel.picks].filter(([id]) => geoOk || !isGeoId(cube, id)).flatMap(([, ms]) => ms.map((m) => new Set(tokens(m.label))));
    const titleT = new Set(tokens(cube.title));
    const dist = distinctSides(sides);
    const miss = sides.filter((s, i) => {
      const st = [...dist[i]].filter((t) => !titleT.has(t));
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
      // A unit-carrying (measure) dimension lists measures, not products: the measure checks own it.
      if (!d.carries_unit && d.members.length >= 6 && !d.members.some((m) => m.depth === 0 && headline(d, m))) {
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
  bind(cube);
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
  bind(cube);
  const left = uncovered(cube, sel, ctx);
  if (!left.length) return undefined;
  const picks = new Map(sel.picks);
  const titleT = new Set(tokens(cube.title));
  const matched = coordMembers(cube, ctx);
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
      // A query-matched coordinate that says the word wins ties (it was matched with label and parent path).
      const cm = (matched.get(d.id) ?? []).find((m) => !m.terminated && tokens(m.label).some((t) => alts.has(t)));
      const s = cm ? Math.max(b?.score ?? 0, 0.01) + 0.25 : b?.score ?? 0;
      const m = cm ?? b?.m;
      if (m && s > 0 && (!best || s > best.s)) best = { s, d, m };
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
  bind(cube);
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

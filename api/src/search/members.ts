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
import type { Intent } from "./intent.ts";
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
  petrol: "gasoline", groceries: "food purchased from stores",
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

export function needsModel(cube: CubeInfo): boolean {
  return cube.dimensions.some((d) => !isGeo(d) && d.members.length > 1);
}

export async function selectMembers(cube: CubeInfo, ctx: MemberContext, signal?: AbortSignal):
  Promise<{ selection: Selection; usage?: LlmUsage; dropped: string[]; error?: string }> {
  const base = heuristicSelect(cube, ctx);
  if (!hasOpenAi() || !needsModel(cube) || process.env.STATCAN_MEMBER_LLM === "0") return { selection: base, dropped: [] };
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
      schemaName: "members", schema: MEMBERS_SCHEMA, timeoutMs: Number(process.env.STATCAN_MEMBERS_TIMEOUT_MS) || 6000, signal, maxTokens: 300,
    });
    const v = validateSelection(value, cube, shown, base, ctx);
    return { ...v, usage };
  } catch (e) {
    if (signal?.aborted) throw e;
    return { selection: base, dropped: [], error: (e as Error).message, usage: (e as { usage?: LlmUsage }).usage };
  }
}

// ---------------------------------------------------------------- spec

export function timeWindow(intent: Intent): TimeWindow {
  const t = intent.time;
  if (!t) return { preset: "10Y" };
  const w: TimeWindow = {};
  if (t.from) w.from = t.from;
  if (t.to) w.to = t.to;
  if (!w.from && !w.to) w.preset = t.preset ?? "10Y";
  else if (t.preset === "max" && !w.from) w.preset = "max";
  return w;
}

export function buildSpec(cube: CubeInfo, sel: Selection, intent: Intent): ViewSpec {
  const dims: Record<string, DimensionSel> = {};
  for (const d of cube.dimensions) {
    const ms = sel.picks.get(d.id) ?? [defaultMember(d)];
    const uniq = ms.filter((m, i) => ms.findIndex((x) => x.id === m.id) === i);
    if (uniq.length === 1 && sel.seriesDim !== d.id) dims[String(d.id)] = { use: "fixed", members: { eq: uniq[0].id } };
    else dims[String(d.id)] = { use: "series", members: uniq.length > 1 ? { in: uniq.map((m) => m.id) } : { eq: uniq[0].id } };
  }
  const chart: ChartType = intent.chart_type === "bar" || cube.kind === "snapshot" ? "bar" : "line";
  let transform: Transform = intent.transform;
  if (transform === "pct_change_yoy" && cube.frequency && /occasional|census|every 5/i.test(cube.frequency)) transform = "level";
  return { v: 1, layers: [{ pid: cube.pid, dims }], time: timeWindow(intent), transform, chart: { type: chart } };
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

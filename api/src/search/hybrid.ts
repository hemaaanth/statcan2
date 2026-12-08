/**
 * Hybrid retrieval over the full catalog: BM25 + local bge-small vectors for each search phrase, weighted reciprocal
 * rank fusion (k = 60), an active/fresh + geography prior, then a deterministic rerank (member coverage, geography fit,
 * freshness, frequency, pool rank). No concept table, no per-family caps.
 */
import type { TableDoc } from "./backend.ts";
import type { Catalog } from "./catalog.ts";
import { BGE_QUERY_PREFIX, type Embedder } from "./embed.ts";
import { PROVINCES } from "./places.ts";
import { fold, tokens } from "./text.ts";
import { tierPenalty } from "./enrich.ts";

export const POOL_K = 40;
export const SHOW_N = 15;
const RRF_K = 60;

export const TRANSFORM_WORDS = new Set(tokens("growth change percent percentage year over yoy monthly month annual since last trend rate of", true));
export const TIME_WORDS = new Set(tokens("year years month months last since past recent ago decade decades today now", true));

export interface RetrievalInput {
  phrases: string[];
  places: string[];
  byProvince: boolean;
  /** Tokens the table must cover: core query words (without places, time and transform words). */
  core: string[];
  /** The query is about a census-only topic or asks for the census: no cap on 2021 Census tables. */
  censusOk?: boolean;
  /** U2B: the raw query (tier unlock words). */
  q?: string;
}

/** 2021 Census snapshot tables allowed in the pool and in the shown list, unless the query is census-type. There are
 * hundreds of near-identical census tables; uncapped, they push the regularly updated estimates tables out of view. */
export const CENSUS_CAP = { pool: 12, shown: 5 };
const CENSUS_TOPIC = /\b(census|2021|languages?|mother tongue|ethnic|ethnicity|visible minorit\w*|religio\w*|commut\w*|dwelling types?|structural type|indigenous|first nations|metis|inuit|citizenship|place of birth|ancestry|ancestr\w*|racial|racialized|household size|knowledge of)\b/;
export function censusTopic(q: string): boolean { return CENSUS_TOPIC.test(q.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")); }

/** Keep at most `cap` items matching `is` within the first `window`; the overflow moves just after the window. */
export function capWithin<T>(list: T[], is: (x: T) => boolean, cap: number, window: number): T[] {
  const head: T[] = [];
  const over: T[] = [];
  let n = 0;
  let i = 0;
  for (; i < list.length && head.length < window; i++) {
    const x = list[i];
    if (is(x)) { if (n < cap) { head.push(x); n++; } else over.push(x); } else head.push(x);
  }
  return [...head, ...over, ...list.slice(i)];
}

export interface Ranked { pid: string; score: number; cov?: number; geo?: number; fresh?: number; freq?: number }

export interface Retrieval {
  pool: string[];
  ranked: Ranked[];
  semantic: "local" | "openai" | "none";
  ms: { embed: number; bm25: number; vector: number; fuse: number; rerank: number; members?: number };
}

export function rrf(lists: string[][], weights: number[], k = RRF_K): string[] {
  const s = new Map<string, number>();
  lists.forEach((l, li) => l.forEach((p, r) => s.set(p, (s.get(p) ?? 0) + (weights[li] ?? 1) / (k + r + 1))));
  return [...s].sort((a, b) => b[1] - a[1]).map(([p]) => p);
}

export function applyPrior(cat: Catalog, ranked: string[], geoLevels?: string[]): string[] {
  const sc = new Map<string, number>();
  ranked.forEach((p, r) => {
    const i = cat.bm25.pos.get(p);
    const pr = i === undefined ? 0.5 : cat.bm25.prior[i];
    const d = cat.byPid.get(p);
    const g = geoLevels?.length && d ? (geoLevels.some((l) => d.place_levels.includes(l)) ? 1 : 0.75) : 1;
    sc.set(p, (1 / (RRF_K + r + 1)) * pr * g);
  });
  return [...sc].sort((a, b) => b[1] - a[1]).map(([p]) => p);
}

/** Per-query embedding cache, so the raw phrase can be embedded while the LLM intent call is in flight. */
export class QueryVectors {
  private readonly cache = new Map<string, Promise<Float32Array | undefined>>();
  readonly embedder: Embedder | undefined;
  constructor(embedder: Embedder | undefined) { this.embedder = embedder; }
  /** Embed phrases not seen yet in one batch. */
  prefetch(phrases: string[]): void {
    if (!this.embedder) return;
    const todo = [...new Set(phrases.filter((p) => p.trim() && !this.cache.has(p)))];
    if (!todo.length) return;
    const batch = this.embedder.embed(todo.map((p) => BGE_QUERY_PREFIX + p), 128);
    todo.forEach((p, i) => this.cache.set(p, batch.then((v) => v[i]).catch(() => undefined)));
  }
  get(phrase: string): Promise<Float32Array | undefined> {
    this.prefetch([phrase]);
    return this.cache.get(phrase) ?? Promise.resolve(undefined);
  }
}

export type ExtraSemantic = (phrase: string, k: number) => Promise<string[]>;

export async function retrieve(cat: Catalog, input: RetrievalInput, qv: QueryVectors, extra?: ExtraSemantic): Promise<Retrieval> {
  const ms: Retrieval["ms"] = { embed: 0, bm25: 0, vector: 0, fuse: 0, rerank: 0 };
  const phrases = [...new Set(input.phrases.map((p) => p.trim()).filter(Boolean))].slice(0, 5);
  const levels = input.byProvince || input.places.some((p) => PROVINCES.includes(p)) ? ["province"] : undefined;
  const lists: string[][] = [];
  const weights: number[] = [];
  const local = Boolean(cat.vectors && qv.embedder);
  let semantic: Retrieval["semantic"] = local ? "local" : extra ? "openai" : "none";
  let t = performance.now();
  qv.prefetch(phrases);
  const vecs = local ? await Promise.all(phrases.map((p) => qv.get(p))) : [];
  const extraLists = !local && extra ? await Promise.all(phrases.slice(0, 2).map((p) => extra(p, 100).catch(() => [] as string[]))) : [];
  if (!local && extra && extraLists.every((l) => !l.length)) semantic = "none";
  ms.embed = performance.now() - t;
  phrases.forEach((p, i) => {
    const w = i === 0 ? 1 : 0.7;
    let t1 = performance.now();
    lists.push(cat.bm25.search(p, { k: 100, geoLevels: levels }).map((r) => r.pid)); weights.push(w);
    ms.bm25 += performance.now() - t1;
    t1 = performance.now();
    const v = vecs[i];
    if (v && cat.vectors) { lists.push(cat.vectors.search(v, 100, (pid) => cat.byPid.has(pid)).map((r) => r.pid)); weights.push(w); }
    else if (extraLists[i]?.length) { lists.push(extraLists[i].filter((pid) => cat.byPid.has(pid))); weights.push(w); }
    ms.vector += performance.now() - t1;
  });
  // U2B: direct non-geography member search, one more RRF list.
  if (cat.members && phrases[0]) {
    const t1 = performance.now();
    lists.push(cat.members.search(input.q && phrases.length === 1 ? input.q : phrases[0], 100).map((r) => r.pid).filter((p) => cat.byPid.has(p)));
    weights.push(Number(process.env.STATCAN_MEMBER_W) || 0.6);
    ms.members = performance.now() - t1;
  }
  // U2B: headline-only BM25 list over the widest phrase, so the official headline table enters the pool for short queries.
  if (HEAD_W && cat.docs[0]?.tier !== undefined && phrases.length) {
    const t1 = performance.now();
    lists.push(cat.bm25.search(phrases[phrases.length - 1], { k: 30, geoLevels: levels, only: (d) => (d.tier ?? "").startsWith("headline") }).map((r) => r.pid));
    weights.push(HEAD_W);
    ms.bm25 += performance.now() - t1;
  }
  // Named places: one more BM25 list with the place words, so tables that publish the place enter the pool.
  if (input.places.length && phrases[0]) {
    const t1 = performance.now();
    lists.push(cat.bm25.search(`${phrases[0]} ${input.places.join(" ")}`, { k: 100, geoLevels: levels }).map((r) => r.pid)); weights.push(0.7);
    ms.bm25 += performance.now() - t1;
  }
  t = performance.now();
  const isCensus = (pid: string) => cat.byPid.get(pid)?.family === "census_2021";
  const fused = applyPrior(cat, rrf(lists, weights), levels);
  const pool = (input.censusOk ? fused : capWithin(fused, isCensus, CENSUS_CAP.pool, POOL_K)).slice(0, POOL_K);
  ms.fuse = performance.now() - t;
  t = performance.now();
  const ranked0 = rerank(cat, pool, input);
  const ranked = input.censusOk ? ranked0 : capWithin(ranked0, (r) => isCensus(r.pid), CENSUS_CAP.shown, SHOW_N);
  ms.rerank = performance.now() - t;
  return { pool, ranked, semantic, ms };
}

/**
 * One slate from several retrieval pools (rule reading of the raw query + model search phrases): each pool is reranked
 * under the final reading (its geography and core words), then the reranked lists are fused by RRF. Two identical
 * readings give exactly the single-reading order. `score` on the result is the fused RRF score.
 */
export function mergeRanked(cat: Catalog, pools: string[][], input: RetrievalInput): Ranked[] {
  const isCensus = (pid: string) => cat.byPid.get(pid)?.family === "census_2021";
  // Each list ranks the union of all pools. A table one pool missed goes after that pool's own hits (lowest
  // pool-rank bonus) but keeps its coverage / geography / freshness score, so one recall miss does not bury it.
  const union = [...new Set(pools.flat())];
  const lists = pools.filter((p) => p.length).map((pool) => {
    const own = new Set(pool);
    const r = rerank(cat, [...pool, ...union.filter((p) => !own.has(p))], input);
    return input.censusOk ? r : capWithin(r, (x) => isCensus(x.pid), CENSUS_CAP.shown, SHOW_N);
  });
  const info = new Map<string, Ranked>();
  for (const l of lists) for (const r of l) if (!info.has(r.pid)) info.set(r.pid, r);
  const score = new Map<string, number>();
  for (const l of lists) l.forEach((r, i) => score.set(r.pid, (score.get(r.pid) ?? 0) + 1 / (RRF_K + i + 1)));
  const fused = [...info.values()].map((r) => ({ ...r, score: score.get(r.pid)! })).sort((x, y) => y.score - x.score);
  return input.censusOk ? fused : capWithin(fused, (x) => isCensus(x.pid), CENSUS_CAP.shown, SHOW_N);
}

/** A strong table outside the shown slate: covers every core word and named place, is current, and its title says at least half the core words. */
export function strongMatch(cat: Catalog, r: Ranked, core: string[]): boolean {
  const d = cat.byPid.get(r.pid);
  const c = core.filter((t) => !TRANSFORM_WORDS.has(t) && !TIME_WORDS.has(t));
  if (!d || !c.length || (r.cov ?? 0) < 1 || (r.geo ?? 0) < 1 || (r.fresh ?? 0) < 0.6) return false;
  const title = new Set(tokens(d.search_title || d.title));
  return c.filter((t) => title.has(t)).length / c.length >= 0.5;
}

// ---------------------------------------------------------------- rerank

const docTokens = new WeakMap<TableDoc, Set<string>>();
const docMembers = new WeakMap<TableDoc, string>();

const titleTok = new WeakMap<TableDoc, Set<string>>();
function titleTokens(d: TableDoc): Set<string> {
  let s = titleTok.get(d);
  if (!s) { s = new Set(tokens(`${d.search_title || d.title} ${TITLE_ALIASES ? d.search_aliases ?? "" : ""}`)); titleTok.set(d, s); }
  return s;
}

export function tokensOf(d: TableDoc): Set<string> {
  let s = docTokens.get(d);
  if (!s) {
    s = new Set(tokens(`${d.search_title || d.title} ${d.search_aliases ?? ""} ${d.search_members.slice(0, 200_000)} ${d.search_dimensions}`));
    docTokens.set(d, s);
  }
  return s;
}

function membersOf(d: TableDoc): string {
  let s = docMembers.get(d);
  if (s === undefined) {
    s = `| ${fold(d.search_members)} |`;
    docMembers.set(d, s);
  }
  return s;
}

/** Does the table publish this place (exact label, "Label, Province" or "Label (...)")? */
export function docHasPlace(d: TableDoc, label: string): boolean {
  const m = membersOf(d);
  const l = fold(label);
  // U2B: also "Ontario [35]" (labels with a bracketed geography code).
  return m.includes(`| ${l} |`) || m.includes(`| ${l},`) || m.includes(`| ${l} (`) || m.includes(`| ${l} [`);
}

const HEAD_W = Number(process.env.STATCAN_HEAD_W ?? 0.6);
const TITLE_ALIASES = process.env.STATCAN_TITLE_ALIASES === "1";
const U2B_FRESH = process.env.STATCAN_U2B_FRESH !== "0";
const TITLE_W = Number(process.env.STATCAN_TITLE_W ?? 0.6);

export function freshness(d: TableDoc, now = new Date()): number {
  const y = now.getUTCFullYear();
  const today = now.toISOString().slice(0, 10);
  const pm = d.period_max || "";
  if (pm > `${y}-12-31` && Number(pm.slice(0, 4)) > y + 1) return 0.3; // projection tables
  // Census 2021 profile tables are the latest census, but a current estimate (when one exists) should win.
  if (d.family === "census_2021") return 0.6;
  if (pm >= `${y - 2}-06-01` && pm <= today) return 1;
  // U2B: annual tables (accounts, wages, GHG) are published 1-2 years after the reference year.
  if (U2B_FRESH && /annual|occasional/i.test(d.frequency) && pm >= `${y - 3}-06-01` && pm <= today) return 1;
  return pm >= `${y - 3}-01-01` ? 0.6 : 0;
}

const FREQ: Record<string, number> = { monthly: 1, quarterly: 0.7, weekly: 0.6, daily: 0.5, annual: 0.4 };

/** Frequency prior. "Occasional" tables often say their real frequency in the title (for example "quarterly"). */
export function freqPrior(d: TableDoc): number {
  const f = FREQ[d.frequency.toLowerCase()];
  if (f !== undefined) return f;
  const t = fold(d.title);
  for (const k of ["monthly", "quarterly", "weekly", "annual"]) if (new RegExp(`\\b${k}\\b`).test(t)) return FREQ[k];
  return 0.3;
}

/**
 * Headline prior from the title. Seasonally adjusted series are the headline view; unadjusted, supplementary,
 * "contributions to" and moving-average tables are secondary views of the same measure.
 */
export function headlinePrior(d: TableDoc, local = false): number {
  const t = fold(d.title);
  let s = 0;
  if (/\bunadjusted\b/.test(t)) s -= 0.4;
  else if (/\bseasonally adjusted\b/.test(t)) s += 0.4;
  if (/\bsupplementary\b|\bcontributions? to\b|\bexperimental\b/.test(t)) s -= 0.4;
  // City-level labour data is only published as moving averages, so only penalize them when no place is named.
  if (!local && /\bmoving average\b/.test(t)) s -= 0.4;
  return s;
}

/** No place named: a national answer needs a Canada total. Province-only tables lose unless provinces were asked for. */
export function nationalFit(d: TableDoc, byProvince: boolean): number {
  if (byProvince || !d.place_levels.length || d.place_levels.includes("country")) return 1;
  return 0.3;
}

export function rerank(cat: Catalog, pool: string[], input: RetrievalInput): Ranked[] {
  const core = new Set(input.core.filter((t) => !TRANSFORM_WORDS.has(t) && !TIME_WORDS.has(t)));
  const out: Ranked[] = [];
  pool.forEach((pid, r) => {
    const d = cat.byPid.get(pid);
    if (!d) return;
    const have = tokensOf(d);
    const cov = core.size ? [...core].filter((t) => have.has(t)).length / core.size : 1;
    const geo = input.places.length ? input.places.filter((p) => docHasPlace(d, p)).length / input.places.length : nationalFit(d, input.byProvince);
    const fresh = freshness(d);
    const freq = freqPrior(d);
    // U2B: title coverage (the headline table names the measure in its title; narrow tables match through members).
    const tt = core.size && TITLE_W ? titleTokens(d) : undefined;
    const tcov = tt ? [...core].filter((t) => tt.has(t)).length / core.size : 0;
    const head = headlinePrior(d, input.places.length > 0) + tierPenalty(d, input.q ?? input.phrases.join(" ")) + TITLE_W * tcov;
    // Weights tuned on the dev split only: coverage, geography fit, freshness, frequency, headline, pool rank.
    out.push({ pid, cov, geo, fresh, freq, score: 2 * cov + 1.5 * geo + 0.6 * fresh + 1 * freq + head + 2 / (1 + r / 3) });
  });
  out.sort((a, b) => b.score - a.score);
  return out;
}

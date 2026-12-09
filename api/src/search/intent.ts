/**
 * Step 1: query intent. One small-model call (MODELS.intent) with a strict JSON schema, or a deterministic heuristic when the key is
 * missing or the call fails. Both produce the same `Intent`. Search phrases are for retrieval only; places, time and
 * transform drive the spec. Places always pass through the catalog gazetteer, so they match published member labels.
 */
import type { TimePreset, Transform } from "../spec.ts";
import { chatJson, hasOpenAi, llmErrorCode, MODELS, type LlmUsage } from "./openai.ts";
import { FOREIGN, FOREIGN_OK, FOREIGN_SHORT, PROVINCES, type Gazetteer } from "./places.ts";
import { fold, tokens, words, STOP } from "./text.ts";
import { existsSync } from "node:fs";
import { readTextMaybeGz } from "./gz.ts";
import { acronymEntryOk } from "./artifacts.ts";
import { dirname, join } from "node:path";

export type GeoScope = "national" | "places" | "by_province" | "by_cma";

/** `ago`: a relative start, in months before the chosen table's latest published period ("compared to two months ago").
 * buildSpec resolves it to `from` once the table is known, so a series that lags the calendar still spans two periods. */
export interface TimeAsk { from?: string; to?: string; preset?: TimePreset; ago?: number }

/** "YYYY-MM", `months` before the month of `date` (an ISO date or "YYYY-MM"). */
export function monthsBefore(date: string, months: number): string {
  const start = Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1 - months;
  return `${Math.floor(start / 12)}-${String((start % 12) + 1).padStart(2, "0")}`;
}

export interface Intent {
  status: "chart" | "no_match" | "need_more";
  reason: string;
  search_phrases: string[];
  topic: string;
  places: string[];
  geo_scope: GeoScope;
  time: TimeAsk | null;
  /** The asked window ends before the freshness floor; old data is what the user wants. */
  historical: boolean;
  /** Base period for an indexed chart ("indexed to 2015", "2015 = 100"). Never a time window. */
  index_base: string | null;
  transform: Transform;
  chart_type: "line" | "bar" | null;
  is_comparison: boolean;
  compare: string[] | null;
  is_broad: boolean;
  requested_statistic: string | null;
  member_hints: string[];
  caveat: string | null;
  source: "openai" | "heuristic";
}

export const ACRONYM: Record<string, string> = {
  cpi: "consumer price index", gdp: "gross domestic product", lfs: "labour force survey labour force characteristics",
  ei: "employment insurance", nhpi: "new housing price index", ippi: "industrial product price index", rmpi: "raw materials price index",
  seph: "survey of employment payrolls and hours earnings", "r&d": "research and development", rd: "research and development",
  ghg: "greenhouse gas emissions", cma: "census metropolitan area", hpi: "housing price index", tfp: "total factor productivity",
  gst: "goods and services tax", hst: "harmonized sales tax", ai: "artificial intelligence", ev: "electric vehicles", evs: "electric vehicles",
  rrsp: "registered retirement savings plan", tfsa: "tax-free savings account", cpp: "canada pension plan", oas: "old age security",
  lico: "low income cut-offs", mbm: "market basket measure", lim: "low income measure", noc: "national occupational classification",
  naics: "north american industry classification system", sme: "small and medium enterprises", fdi: "foreign direct investment",
};

/**
 * U2D: the auto-acronym index (build/acronyms.py, mined from every catalog title and survey name; no hand list).
 * Path: STATCAN_ACRONYMS, else acronyms.json next to STATCAN_ENRICH. The few hand-written ACRONYM entries above win.
 * An entry without a non-empty string `expansion` is skipped (acronymEntryOk), so a bad entry never throws later.
 */
let autoAcr: Map<string, string> | undefined;
export function autoAcronyms(): Map<string, string> {
  if (autoAcr) return autoAcr;
  autoAcr = new Map();
  if (process.env.STATCAN_AUTO_ACRONYMS === "0") return autoAcr;
  const p = process.env.STATCAN_ACRONYMS || (process.env.STATCAN_ENRICH ? join(dirname(process.env.STATCAN_ENRICH), "acronyms.json") : "");
  try {
    if (p && existsSync(p)) for (const [k, v] of Object.entries(JSON.parse(readTextMaybeGz(p)) as Record<string, unknown>)) if (acronymEntryOk(v)) autoAcr.set(k, v.expansion);
  } catch { /* no index: hand entries only */ }
  return autoAcr;
}
/** Tests: forget the loaded auto-acronym index, so the next call reads STATCAN_ACRONYMS again. */
export function resetAutoAcronyms(): void { autoAcr = undefined; }
/** Expansion of one query word (hand entry first, then the auto index). */
export function acronym(w: string): string | undefined {
  const k = w.toLowerCase().replace(/\./g, "");
  return (Object.hasOwn(ACRONYM, k) ? ACRONYM[k] : undefined) ?? autoAcronyms().get(k);
}
/** All acronym expansions named in a query. */
export function queryAcronyms(q: string): string[] {
  const lq = fold(q);
  const out = words(lq).map(acronym).filter((x): x is string => Boolean(x));
  if (/\br&d\b/.test(lq)) out.push(ACRONYM["r&d"]);
  return [...new Set(out)];
}

/** U2D: the query names a unit of time ("how much time", "hours", "how long"): "spend" then means time use, not dollars. */
export const TIME_ASK = /\b(time|hours?|hrs|minutes?|mins?|days?|weeks?|duration|how long)\b/i;
export const SPEND_WORD = /^(spend|spends|spending|spent)$/i;

/**
 * Everyday words for the overall price level ("cost of living", "living costs", "living expenses"). The official measure
 * is the Consumer Price Index; these words ask for a dollar amount only when the query says so ("in dollars", "$").
 * A general phrase rule, not a table list.
 */
export const PRICE_LEVEL_IDIOM = /\b(?:costs? of living|cost-of-living|living (?:costs?|expenses?))\b/gi;
export const PRICE_LEVEL_TOPIC = "consumer price index";
/** An explicit dollar qualifier: the query asks for a currency amount, so the price-level idiom keeps its own words. */
export const EXPLICIT_DOLLARS = /\$|\bdollars?\b|\bcad\b/i;
/** A living-cost phrase with an explicit dollar qualifier ("living expenses in CAD"): a currency ask. Scoped to the idiom,
 * because a bare "CAD" or "$" elsewhere is not a unit ask ("CAD population" is an acronym; "share over $100,000" is a share). */
export const livingCostInDollars = (q: string) => new RegExp(PRICE_LEVEL_IDIOM.source, "i").test(q) && EXPLICIT_DOLLARS.test(q);
export const priceLevelIdiom = (q: string) => new RegExp(PRICE_LEVEL_IDIOM.source, "i").test(q) && !EXPLICIT_DOLLARS.test(q);
/** The query with each price-level idiom replaced by the official measure name (dollar and price word checks use this). */
export const withoutPriceIdiom = (q: string) => (priceLevelIdiom(q) ? q.replace(PRICE_LEVEL_IDIOM, PRICE_LEVEL_TOPIC) : q);

/** Query word -> phrase as published in member labels. */
export const SYN: Record<string, string> = {
  youth: "15 to 24 years", young: "15 to 24 years", senior: "65 years and over", seniors: "65 years and over", elderly: "65 years and over",
  women: "women+ females", woman: "women+ females", female: "females women+", men: "men+ males", male: "males men+",
  kids: "children", children: "children", babies: "births", baby: "births", born: "births", die: "deaths", dying: "deaths", died: "deaths",
  moving: "migrants migration", move: "migrants migration", jobs: "employment labour force", job: "employment labour force",
  inflation: "consumer price index all-items", unemployement: "unemployment", cost: "price", costs: "price",
  spending: "expenditures", spend: "expenditures", salary: "wages", salaries: "wages", pay: "wages earnings", make: "wages earnings",
  homes: "dwelling", houses: "dwelling", house: "dwelling",
};

const TRANSFORM_WORDS = new Set(tokens("growth change percent percentage year over yoy monthly month annual since last trend rate of", true));
const TIME_WORDS = new Set(tokens("year years month months last since past recent ago decade decades today now", true));
const VAGUE = new Set("data stats statistics info information numbers number chart graph table tables something anything stuff canada hi hello test help".split(" "));
const NUM: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, fifteen: 15,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, a: 1, couple: 2, few: 3 };

export const CURRENT_YEAR = () => new Date().getUTCFullYear();

/** "indexed to 2015", "index 2015=100", "(2015 = 100)", "base year 2015", "rebased to 2015-01". */
const INDEX_BASE = [
  /\b(?:indexed|rebased|index(?:ed)?|normali[sz]ed)\s+(?:to|on|at|from)\s+((?:19|20)\d\d(?:-(?:0[1-9]|1[0-2]))?)\b/,
  /\b((?:19|20)\d\d(?:-(?:0[1-9]|1[0-2]))?)\s*=\s*100\b/,
  /\bbase(?:\s+(?:year|period))?\s*[:=]?\s*((?:19|20)\d\d(?:-(?:0[1-9]|1[0-2]))?)\b/,
];

export function parseIndexBase(q: string): { base: string | null; rest: string } {
  const lq = fold(q);
  for (const rx of INDEX_BASE) {
    const m = rx.exec(lq);
    if (m) return { base: m[1], rest: `${lq.slice(0, m.index)} ${lq.slice(m.index + m[0].length)}` };
  }
  return { base: null, rest: lq };
}

/** Relative and explicit time phrases, deterministic. An index base year is removed first: it is not a window. */
export function parseTime(q: string, year = CURRENT_YEAR()): { time: TimeAsk | null; explicit: boolean } {
  const lq = parseIndexBase(q).rest;
  let m = lq.match(/\b((?:19|20)\d\d)\s*(?:to|-|–|through|until|and|till)\s*((?:19|20)\d\d)\b/);
  if (m) return { time: { from: m[1], to: m[2] }, explicit: true };
  if ((m = lq.match(/\b(?:since|from|after) ((?:19|20)\d\d)\b/))) return { time: { from: m[1] }, explicit: true };
  if ((m = lq.match(/\b(?:before|until|up to) ((?:19|20)\d\d)\b/))) return { time: { to: m[1], preset: "max" }, explicit: true };
  if (/\b(since|after|during) (the )?(covid|pandemic|covid-19|coronavirus)\b/.test(lq)) return { time: { from: "2020" }, explicit: true };
  if (/\b(since|after) (the )?(2008|financial crisis|great recession)\b/.test(lq)) return { time: { from: "2008" }, explicit: true };
  if ((m = lq.match(/\b(?:last|past|previous) (\d+|[a-z]+) (years?|decades?)\b/))) {
    let n = /^\d+$/.test(m[1]) ? Number(m[1]) : NUM[m[1]] ?? 0;
    if (m[2].startsWith("decade")) n *= 10;
    if (n > 0) {
      if (n <= 1) return { time: { preset: "2Y" }, explicit: true };
      if (n === 2) return { time: { preset: "2Y" }, explicit: true };
      if (n <= 5) return { time: { preset: "5Y" }, explicit: true };
      if (n <= 10) return { time: { preset: "10Y" }, explicit: true };
      if (n <= 20) return { time: { preset: "20Y" }, explicit: true };
      return { time: { from: String(year - n) }, explicit: true };
    }
  }
  // "compared to five years ago": the window is exactly that span, so the change is measured from then to now.
  // The window starts exactly that span before the table's latest period: a year preset (view.ts counts it back from
  // the latest data) or `ago` months (resolved by buildSpec against the table's period_max), never the wall clock.
  const span = comparedSpan(lq);
  if (span && spanTransform(span) === "pct_change_window") {
    const n = span.months / 12;
    if ([2, 5, 10, 20].includes(n)) return { time: { preset: `${n}Y` as TimePreset }, explicit: true };
    return { time: { ago: span.months }, explicit: true };
  }
  const ago = yearsAgo(lq);
  if (ago !== null) {
    const n = Math.ceil(ago);
    if (n <= 1) return { time: { preset: "2Y" }, explicit: true };
    if (n <= 4) return { time: { preset: "5Y" }, explicit: true };
    if (n <= 9) return { time: { preset: "10Y" }, explicit: true };
    if (n <= 19) return { time: { preset: "20Y" }, explicit: true };
    return { time: { from: String(year - n - 1) }, explicit: true };
  }
  if (/\b(last|past) decade\b/.test(lq)) return { time: { preset: "10Y" }, explicit: true };
  if (/\b(all time|historical(ly)?|long[- ]term|over time since records)\b/.test(lq)) return { time: { preset: "max" }, explicit: true };
  if ((m = lq.match(/\b(?:in|for|during) ((?:19|20)\d\d)\b/))) return { time: { from: m[1], to: m[1] }, explicit: true };
  if ((m = lq.match(/\b((?:19|20)\d\d)\b/)) && Number(m[1]) <= year) return { time: { from: m[1], to: m[1] }, explicit: true };
  return { time: null, explicit: false };
}

/** "a year ago", "5 years ago", "three months ago": the count of years (months count as a fraction); null when absent. */
const AGO = /\b(a|an|one|\d+|[a-z]+) (years?|months?|quarters?|decades?) ago\b/;
function yearsAgo(lq: string): number | null {
  const m = lq.match(AGO);
  if (!m) return null;
  const n = /^(a|an|one)$/.test(m[1]) ? 1 : /^\d+$/.test(m[1]) ? Number(m[1]) : NUM[m[1]] ?? 0;
  if (!n) return null;
  return m[2].startsWith("decade") ? n * 10 : m[2].startsWith("year") ? n : m[2].startsWith("quarter") ? n / 4 : n / 12;
}

/**
 * A compared side that names only a time ("a year ago", "last year", "5 years ago", "2019", "before the pandemic")
 * compares the same measure over time. It is not a category, so it never becomes a compared side.
 */
const TIME_SIDE = new RegExp(`^(?:(?:the )?same (?:time|month|quarter|period|week) )?(?:${AGO.source.slice(2, -2)}|(?:the )?(?:last|previous|prior) (?:year|month|quarter|decade|week)|(?:in |back in )?(?:19|20)\\d\\d|(?:before|pre)[- ](?:the )?(?:covid(?:-19)?|pandemic)|then|now|today|this (?:year|month|quarter))$`);
/** A trailing place or scope phrase after the time ("a year ago in Ontario", "last year in BC", "1 year ago for Canada"). */
const TRAILING_SCOPE = /\s+(?:in|for|across|at|within|throughout)\s+.+$/;
export function timeOnlySide(side: string): boolean {
  const s = fold(side).replace(/[?!.]+$/, "").replace(/\s+/g, " ").trim();
  return TIME_SIDE.test(s) || TIME_SIDE.test(s.replace(TRAILING_SCOPE, ""));
}
/** Compared sides, when at least two remain and none is only a time. */
export function categorySides(sides: string[] | null | undefined): string[] | null {
  const s = (sides ?? []).map((x) => x.trim()).filter(Boolean);
  return s.length >= 2 && !s.some(timeOnlySide) ? s : null;
}

/**
 * "compared to five years ago", "vs last month", "than the same quarter a year ago": the past time a value is compared
 * against. Returns the span in months and the matched phrase (with the comparison word), or null.
 */
const UNIT_MONTHS: Record<string, number> = { year: 12, month: 1, quarter: 3, decade: 120 };
const VS_TIME = /\b(?:compared (?:to|with)|vs\.?|versus|than|from|against) (?:(?:the )?same (?:time|month|quarter|period|week) )?(?:(a|an|one|\d+|[a-z]+) (year|month|quarter|decade)s? ago|(?:the )?(?:last|previous|prior) (year|month|quarter|decade))\b/;
export function comparedSpan(q: string): { months: number; phrase: string; period: boolean } | null {
  const m = fold(q).match(VS_TIME);
  // "data from last month" names a period, not a comparison; "up from last year" and "down from 5 years ago" compare.
  if (!m || (m[0].startsWith("from") && m[3] && m[3] !== "year")) return null;
  const n = m[3] ? 1 : /^(a|an|one)$/.test(m[1]) ? 1 : /^\d+$/.test(m[1]) ? Number(m[1]) : NUM[m[1]] ?? 0;
  const unit = m[3] ?? m[2];
  const months = n * UNIT_MONTHS[unit];
  return months > 0 ? { months, phrase: m[0], period: n === 1 && (unit === "month" || unit === "quarter") } : null;
}
/** The transform a compared span asks for: one year is year over year, one month or one quarter is the previous
 * period, any other span ("two months ago", "five years ago") is the change over exactly that window. */
function spanTransform(span: { months: number; period: boolean }): Transform {
  return span.months === 12 ? "pct_change_yoy" : span.period ? "pct_change_period" : "pct_change_window";
}

export function isHistorical(t: TimeAsk | null, year = CURRENT_YEAR()): boolean {
  return Boolean(t?.to && Number(t.to.slice(0, 4)) < year - 3);
}

export function parseTransform(q: string): Transform | null {
  const lq = fold(q);
  if (/\b(month over month|m\/m|monthly (percent(age)? )?change|monthly growth|month-to-month|quarterly (percent(age)? )?change|quarter over quarter)\b/.test(lq)) return "pct_change_period";
  if (/\b(year over year|year-over-year|yoy|y\/y|annual (percent(age)? )?change|12-month change|inflation rate|growth rate|growth)\b/.test(lq)) return "pct_change_yoy";
  if (/\binflation\b/.test(lq) && !/\b(index|cpi level)\b/.test(lq)) return "pct_change_yoy";
  // "up compared to a year ago" (one year), "vs last month" (previous period), "compared to five years ago" (the window).
  const span = comparedSpan(lq);
  if (span) return spanTransform(span);
  if (/\b(indexed|index to|rebased|cumulative)\b/.test(lq) || parseIndexBase(q).base) return "index_first";
  return null;
}

const DECLINE = {
  forecast: "Statistics Canada publishes observed data, not forecasts of future values.",
  private: "Data about a named person or private household is confidential; Statistics Canada publishes only aggregate statistics.",
  weather: "Weather and temperature data come from Environment and Climate Change Canada, not Statistics Canada tables.",
  foreign: "Statistics Canada tables cover Canada; data for other countries is not published here.",
  causal: "Statistics Canada data shows what changed, not why; ask for the measure itself (for example \"rent in Toronto\").",
  howto: "This is a how-to or service question, not a statistic. Statistics Canada tables publish data, not instructions.",
  vague: "Please name a topic, for example population, jobs, rent or prices.",
};

/** The query involves Canada: Canadians, a province or territory, or a Canadian origin or destination. */
const CANADA_INVOLVED = new RegExp(`\\b(canad(a|ian|ians)|${PROVINCES.map((p) => fold(p)).join("|")}|ontarians?|quebecers?|albertans?|british columbians?)\\b`);

export function declineRules(q: string, gaz?: Gazetteer): { status: Intent["status"]; reason: string } | undefined {
  const lq = fold(q).trim();
  const ws = words(q);
  const acr = queryAcronyms(q).length > 0; // U2D: the acronym lookup runs before any vague decline
  if (!acr && ws.join("").length < 2) return { status: "need_more", reason: DECLINE.vague };
  if (!acr && ws.every((w) => VAGUE.has(w) || STOP.has(w) || w.length < 2)) return { status: "need_more", reason: DECLINE.vague };
  if (/\b(forecasts?|predict(ion|ions|ed)?|projected for|will (be|go|rise|fall|increase|decrease)|going to (be|rise|fall)|next (year|month|quarter|decade)|in (20[3-9]\d))\b/.test(lq) &&
    !/\bprojections?\b/.test(lq)) return { status: "no_match", reason: DECLINE.forecast };
  if (/\bmy (neighbou?r|friend|boss|wife|husband|partner|mom|mother|dad|father|brother|sister|colleague|coworker|son|daughter|landlord)\b/.test(lq)) return { status: "no_match", reason: DECLINE.private };
  const name = q.match(/\b(?:of|for|about|earns?|makes?) ([A-Z][a-z]+ [A-Z][a-z]+)\b/);
  if (name && !(gaz?.find(name[1]).length) && !/^(Nova Scotia|New Brunswick|Prince Edward|British Columbia|Northwest Territories|Statistics Canada|Consumer Price|Labour Force)/.test(name[1]))
    return { status: "no_match", reason: DECLINE.private };
  if (/\b(weather|temperature|rainfall|snowfall|precipitation|humidity|forecast high)\b/.test(lq)) return { status: "no_match", reason: DECLINE.weather };
  // Foreign-domestic statistics are declined; cross-border questions that involve Canada (Canadians, a province, trade,
  // travel, a comparison with Canada) are allowed.
  if ((FOREIGN.test(lq) || FOREIGN_SHORT.test(q) || /^(the )?us\b|\b(in|for) the us\b/.test(lq)) && !FOREIGN_OK.test(lq) && !CANADA_INVOLVED.test(lq))
    return { status: "no_match", reason: DECLINE.foreign };
  if (/^(why|what caused|what is causing|what's causing|how come)\b|\bwhy (is|are|did|do|does|has|have)\b/.test(lq)) return { status: "no_match", reason: DECLINE.causal };
  if (/^(how (do|can|should|would) i|how to|where (do|can) i|can i|should i)\b|\b(file|filing|submit) (my |your )?(taxes|tax return)\b|\b(apply|application) for\b|\b(log ?in|sign ?in|password|recipe)\b/.test(lq))
    return { status: "no_match", reason: DECLINE.howto };
  return undefined;
}

function geoScope(lq: string, places: string[]): GeoScope {
  if (/\bby (province|provinces|region|territory)\b|\bprovincial(ly)?\b|\b(across|all|each|every) (the )?provinces?\b|\bprovince by province\b/.test(lq)) return "by_province";
  if (/\bby (cma|city|cities|metro|metropolitan( area)?s?|urban area)\b|\b(across|all|each|major) cities\b/.test(lq)) return "by_cma";
  return places.length ? "places" : "national";
}

function requestedStatistic(lq: string): string | null {
  // Pay words only: "how much" alone asks for any quantity (litres, tonnes, dollars), so it never implies earnings.
  if (/\b(wages?|salary|salaries|earn|earns|earning|earnings|paid|paycheque|paycheck|income)\b|\bpay\b(?! for)|\bmakes? (money|per|an? (hour|year|week|month))\b/.test(lq))
    return /\bincome\b/.test(lq) ? "income (dollars)" : "earnings (dollars)";
  if (/\b(price|cost|costs|expensive)\b/.test(lq)) return "price";
  if (/\brate\b/.test(lq)) return "rate";
  if (/\b(how many|number of|count)\b/.test(lq)) return "count";
  if (/\b(median)\b/.test(lq)) return "median";
  if (/\b(average|mean)\b/.test(lq)) return "average";
  if (/\b(percent|percentage|share|proportion)\b/.test(lq)) return "percent";
  return null;
}

/**
 * U2B parser: turn common question forms into the measure words StatCan uses (generic templates, not per query).
 * "how much do nurses make" -> "nurses wages"; "what is the price of X" -> "price of X"; "how many X are there" -> "number of X".
 */
export function rewriteQuestion(q: string): string {
  let s = ` ${q.trim().replace(/[?!.]+$/, "")} `;
  s = s.replace(/\s(?:how much|what) (?:do|does|did|can) (?:an? |the )?(.+?) (?:make|earn|get paid|take home)( an? (?:hour|year|week|month)| per (?:hour|year|week|month))?\s/i, " $1 wages$2 ");
  s = s.replace(/\s(?:what is|what's|whats|what are|tell me|show me|give me) (?:the |a )?/i, " ");
  s = s.replace(/\show many (.+?) (?:are there|is there|were there|live|lived)\b/i, " number of $1 ");
  s = s.replace(/\show many\s/i, " number of ");
  return s.replace(/\s+/g, " ").trim() || q;
}

/** Deterministic intent (offline, or when the LLM call fails). */
export function heuristicIntent(q0: string, gaz: Gazetteer): Intent {
  // "cost of living" reads as the CPI before anything else: no dollar or "price" statistic, no "cost" synonym.
  const idiom = priceLevelIdiom(q0);
  const q1 = idiom ? withoutPriceIdiom(q0) : q0;
  const q = process.env.STATCAN_U2B_PARSER === "0" ? q1 : rewriteQuestion(q1);
  const lq = fold(q).trim();
  const base: Intent = {
    status: "chart", reason: "", search_phrases: [], topic: "", places: [], geo_scope: "national", time: null, historical: false, index_base: null,
    transform: "level", chart_type: null, is_comparison: false, compare: null, is_broad: false, requested_statistic: null,
    member_hints: [], caveat: null, source: "heuristic",
  };
  const dec = declineRules(q, gaz);
  if (dec) return { ...base, ...dec };
  const hits = gaz.find(q);
  const places = hits.map((h) => h.label);
  const { time } = parseTime(q);
  const index_base = parseIndexBase(q).base;
  // The time a value is compared against is not a compared category: "food vs shelter compared to a year ago" compares
  // food and shelter, each as a change over one year.
  const span = comparedSpan(lq);
  const sides = (span ? lq.replace(span.phrase, " ").replace(/\s+/g, " ").trim() : lq).split(/\s+(?:vs\.?|versus|compared (?:to|with)|against)\s+/);
  let content = ` ${lq} `;
  for (const h of hits) content = content.replace(new RegExp(`(?<![a-z0-9])${h.span.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`, "g"), " ");
  content = parseIndexBase(content).rest.replace(/\b(?:indexed|rebased)\b/g, " ").replace(/\b(?:19|20)\d\d\b/g, " ").replace(/\b(by|across|each|every|all) (the )?(provinces?|cmas?|cities|regions?|territor(y|ies)|metropolitan areas?)\b/g, " ")
    .replace(/\b(last|past|previous) (\d+|[a-z]+) (years?|decades?|months?)\b|\bsince (the )?(covid|pandemic)\b/g, " ")
    // A time a comparison is made against carries no topic: "sales up compared to a year ago" searches "sales up".
    .replace(new RegExp(`${AGO.source}|\\b(?:the )?(?:same (?:time|month|quarter|period) )?(?:last|previous|prior) (?:year|month|quarter)\\b`, "g"), " ")
    // Comparison words carry no topic (the sides are kept in `compare`); "Toronto vs Vancouver population" searches "population".
    .replace(/(?<![a-z0-9])(?:vs\.?|versus|compared (?:to|with))(?![a-z0-9])/g, " ").replace(/\s+/g, " ").trim()
    // Words left dangling where a place was removed: "population of" -> "population", "average rent in" -> "average rent".
    .replace(/(?:\s+(?:in|of|for|at|to|from|the|and|across))+$/, "").replace(/^(?:(?:in|of|for|at|the)\s+)+/, "");
  const ws = words(lq);
  const acr = queryAcronyms(lq);
  // U2D: "spend time / hours" is time use, not expenditure: no dollar synonym when a time unit is asked.
  const timeAsk = TIME_ASK.test(lq);
  const syn = [...new Set([...ws.filter((w) => SYN[w] && !(timeAsk && SPEND_WORD.test(w))).map((w) => SYN[w]), ...(idiom ? [SYN.inflation] : [])])];
  const phrase = [content, ...acr].join(" ").replace(/\s+/g, " ").trim() || lq;
  const ct = tokens(content).filter((t) => !TRANSFORM_WORDS.has(t) && !TIME_WORDS.has(t));
  const compare = sides.length === 2 ? categorySides(sides) : null;
  return {
    ...base,
    search_phrases: [phrase, ...(syn.length ? [`${phrase} ${syn.join(" ")}`] : [])],
    topic: content,
    places,
    geo_scope: geoScope(lq, places),
    time, historical: isHistorical(time), index_base,
    transform: parseTransform(q) ?? "level",
    is_comparison: Boolean(compare) || places.length >= 2,
    compare,
    // A price-level idiom alone ("cost of living", "cost of living in 2020") is the headline CPI.
    is_broad: !places.length && !compare && (idiom ? tokens(content).every((t) => tokens(PRICE_LEVEL_TOPIC).includes(t) || TRANSFORM_WORDS.has(t) || TIME_WORDS.has(t))
      : ct.length <= 2 && !acr.length && !/\d/.test(lq) && ws.length <= 2),
    requested_statistic: idiom ? null : requestedStatistic(lq),
    member_hints: syn,
  };
}

// ---------------------------------------------------------------- LLM intent

const INTENT_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["status", "reason", "search_phrases", "topic", "geo_scope", "time", "compare_sides", "is_broad", "requested_statistic",
    "member_hints"],
  properties: {
    status: { type: "string", enum: ["chart", "no_match", "need_more"] },
    reason: { type: "string" },
    search_phrases: { type: "array", items: { type: "string" } },
    topic: { type: "string" },
    geo_scope: { type: "string", enum: ["national", "places", "by_province", "by_cma"] },
    time: { type: ["string", "null"] },
    compare_sides: { type: "array", items: { type: "string" } },
    is_broad: { type: "boolean" },
    requested_statistic: { type: ["string", "null"] },
    member_hints: { type: "array", items: { type: "string" } },
  },
} as const;

// Examples here are generic on purpose: none comes from the evaluation queries.
export const INTENT_SYSTEM = `You read a search query for Statistics Canada data tables. Today is ${new Date().toISOString().slice(0, 10)}. Return JSON.
status: "chart" when the query asks, even loosely, for a Canadian statistic (one topic word or an acronym counts).
"no_match" for: causal why-questions; forecasts; data on a named person or one household; another country's own statistics
(anything involving Canada or Canadians with another country — trade, travel, cross-border trips, migration — is "chart"); weather; how-to or service questions. "need_more" when no topic is named.
reason: for no_match or need_more, one plain sentence saying why and what to ask instead; for chart, "".
search_phrases: 3 short phrases in official table wording (measure names, expanded acronyms, category words). Most literal first. No places, no years.
topic: the core measure, without place or time.
geo_scope: by_province (by/across provinces), by_cma (by city or metro area), places (places named), else national.
time: null when no time is said. Else "YYYY..YYYY" (either side may be empty, "YYYY-MM" allowed) or one of latest, 1Y, 2Y, 5Y, 10Y, 20Y, max.
"since 2012" -> "2012.."; "last 10 years" -> "10Y". A base year of an index ("indexed to 2012", "2012=100") is not a time.
compare_sides: the sides of "A vs B" or "compare A and B", as written; else [].
is_broad: a one- or two-word topic with no specific measure.
requested_statistic: the statistic asked, for example "average price", "rate", "count", "dollars", "median"; else null.
member_hints: words as table categories write them, for example "15 to 24 years", "65 years and over", "Women+"; else [].`;

interface RawIntent {
  status: Intent["status"]; reason: string; search_phrases: string[]; topic: string; geo_scope: GeoScope;
  time: string | null; compare_sides: string[]; is_broad: boolean; requested_statistic: string | null; member_hints: string[];
}

export const INTENT_MAX_TOKENS = 120;
const timeRx = /^\d{4}(-\d{2})?$/;
const LATEST_WORDS = /\b(latest|current|currently|now|today|right now|most recent|newest|this (year|month|quarter))\b/;
const PRESETS: TimePreset[] = ["latest", "1Y", "2Y", "5Y", "10Y", "20Y", "max"];

/** The model's compact time ("2012..", "2010..2020", "2019", "10Y") to a time ask; null when unreadable. */
export function readModelTime(t: string | null | undefined): TimeAsk | null {
  const s = String(t ?? "").trim();
  if (!s || s === "null") return null;
  if ((PRESETS as string[]).includes(s)) return { preset: s as TimePreset };
  const [a, b] = s.includes("..") ? s.split("..") : [s, s];
  const out: TimeAsk = {};
  if (a && timeRx.test(a.trim())) out.from = a.trim();
  if (b && timeRx.test(b.trim())) out.to = b.trim();
  return out.from || out.to ? out : null;
}


/** A known acronym in the query fixes the topic: the model sometimes expands it to the wrong measure. */
export function acronymTopic(q: string, topic: string): string {
  const lq = fold(q);
  const acr = queryAcronyms(lq);
  const tt = new Set(tokens(topic));
  const missing = acr.filter((a) => !tokens(a).every((t) => tt.has(t)));
  return missing.length ? missing.join("; ") : topic;
}

export async function llmIntent(q: string, gaz: Gazetteer, signal?: AbortSignal): Promise<{ intent: Intent; usage: LlmUsage }> {
  const { value: r, usage } = await chatJson<RawIntent>({
    model: MODELS.intent, system: INTENT_SYSTEM, user: q.slice(0, 500), schemaName: "intent", schema: INTENT_SCHEMA,
    timeoutMs: Number(process.env.STATCAN_INTENT_TIMEOUT_MS) || 5000, signal, maxTokens: INTENT_MAX_TOKENS, label: "intent",
  });
  const h = heuristicIntent(q, gaz);
  // Places: canonical labels from the gazetteer, from the raw query first, then from what the model read.
  const places = [...h.places];
  const rules = parseTime(q);
  let time: TimeAsk | null = null;
  if (rules.explicit) time = rules.time;
  else if (h.index_base) time = null; // the model may read an index base year as a window
  else {
    time = readModelTime(r.time);
    // "latest" only when the query asks for the current value; otherwise the default window (a single point cannot show a trend).
    if (time?.preset === "latest" && !LATEST_WORDS.test(fold(q))) time = null;
  }
  const phrases = [...new Set((r.search_phrases ?? []).map((s) => s.trim()).filter(Boolean))].slice(0, 4);
  let status = r.status;
  let reason = (r.reason ?? "").trim();
  // Deterministic gate wins on hard refusals the model may miss, and never refuses a real topic for vagueness.
  const dec = declineRules(q, gaz);
  if (status === "chart" && dec && dec.status === "no_match") { status = "no_match"; reason = dec.reason; }
  if (status === "need_more" && !dec && phrases.length && !words(q).every((w) => VAGUE.has(w) || STOP.has(w))) status = "chart";
  // U2D: a known acronym (hand or auto index) is a topic. The model may not know it ("fipi") and say need_more.
  if (status !== "chart" && (!dec || dec.status !== "no_match") && queryAcronyms(q).length) { status = "chart"; reason = ""; }
  if (status !== "chart" && !reason) reason = dec?.reason ?? (status === "need_more" ? DECLINE.vague : "No Statistics Canada table answers this question.");
  const transform = parseTransform(q) ?? "level";
  const lq = fold(q);
  const scope = geoScope(lq, places) !== "national" ? geoScope(lq, places) : places.length ? "places" : r.geo_scope === "by_province" || r.geo_scope === "by_cma" ? r.geo_scope : "national";
  return {
    usage,
    intent: {
      status, reason,
      search_phrases: phrases.length ? [h.search_phrases[0] ?? q, ...phrases.filter((p) => fold(p) !== fold(h.search_phrases[0] ?? ""))].slice(0, 5) : h.search_phrases,
      // A price-level idiom fixes the topic to the CPI: the model may read "cost" as a dollar price.
      topic: priceLevelIdiom(q) ? h.topic : acronymTopic(q, r.topic?.trim() || h.topic),
      places,
      geo_scope: scope,
      time, historical: isHistorical(time), index_base: h.index_base,
      transform: h.index_base ? "index_first" : transform,
      chart_type: null,
      is_comparison: Boolean(categorySides(r.compare_sides)) || h.is_comparison,
      compare: h.compare ?? categorySides(r.compare_sides)?.slice(0, 4) ?? null,
      is_broad: (priceLevelIdiom(q) ? h.is_broad : Boolean(r.is_broad)) && !places.length && !h.compare,
      // U2D: with a time unit asked, a dollar statistic read from "spend" is dropped (time use, not expenditure).
      requested_statistic: priceLevelIdiom(q) ? h.requested_statistic : TIME_ASK.test(q) && /\b(dollars?|spend\w*|expenditures?|cost)\b/i.test(r.requested_statistic ?? "") ? h.requested_statistic
        : r.requested_statistic ?? h.requested_statistic,
      member_hints: [...new Set([...(r.member_hints ?? []), ...h.member_hints])].slice(0, 8),
      caveat: null,
      source: "openai",
    },
  };
}

export async function understand(q: string, gaz: Gazetteer, signal?: AbortSignal): Promise<{ intent: Intent; usage?: LlmUsage; error?: string }> {
  if (!hasOpenAi() || process.env.STATCAN_INTENT === "heuristic") return { intent: heuristicIntent(q, gaz) };
  try {
    return await llmIntent(q, gaz, signal);
  } catch (e) {
    if (signal?.aborted) throw e;
    return { intent: heuristicIntent(q, gaz), error: llmErrorCode(e), usage: (e as { usage?: LlmUsage }).usage };
  }
}

export const isProvince = (label: string) => PROVINCES.includes(label);

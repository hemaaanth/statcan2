/**
 * Step 1: query intent. One gpt-4.1-mini call with a strict JSON schema, or a deterministic heuristic when the key is
 * missing or the call fails. Both produce the same `Intent`. Search phrases are for retrieval only; places, time and
 * transform drive the spec. Places always pass through the catalog gazetteer, so they match published member labels.
 */
import type { TimePreset, Transform } from "../spec.ts";
import { chatJson, hasOpenAi, MODELS, type LlmUsage } from "./openai.ts";
import { FOREIGN, FOREIGN_OK, FOREIGN_SHORT, PROVINCES, type Gazetteer } from "./places.ts";
import { fold, tokens, words, STOP } from "./text.ts";

export type GeoScope = "national" | "places" | "by_province" | "by_cma";

export interface TimeAsk { from?: string; to?: string; preset?: TimePreset }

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

/** Query word -> phrase as published in member labels. */
export const SYN: Record<string, string> = {
  youth: "15 to 24 years", young: "15 to 24 years", senior: "65 years and over", seniors: "65 years and over", elderly: "65 years and over",
  women: "women+ females", woman: "women+ females", female: "females women+", men: "men+ males", male: "males men+",
  kids: "children", children: "children", babies: "births", baby: "births", born: "births", die: "deaths", dying: "deaths", died: "deaths",
  moving: "migrants migration", move: "migrants migration", jobs: "employment", job: "employment",
  restaurants: "food services and drinking places", restaurant: "food services and drinking places",
  inflation: "consumer price index all-items", unemployement: "unemployment", cost: "price", costs: "price",
  spending: "expenditures", spend: "expenditures", salary: "wages", salaries: "wages", pay: "wages earnings", make: "wages earnings",
  homes: "dwelling", houses: "dwelling", house: "dwelling", nurses: "registered nurses nursing", nurse: "registered nurses nursing",
  thefts: "theft", stolen: "theft", cars: "motor vehicle", car: "motor vehicle", gas: "gasoline", groceries: "food purchased from stores",
};

const TRANSFORM_WORDS = new Set(tokens("growth change percent percentage year over yoy monthly month annual since last trend rate of", true));
const TIME_WORDS = new Set(tokens("year years month months last since past recent ago decade decades today now", true));
const VAGUE = new Set("data stats statistics info information numbers number chart graph table tables something anything stuff canada hi hello test help".split(" "));
const NUM: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, fifteen: 15,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, a: 1, couple: 2, few: 3 };

export const CURRENT_YEAR = () => new Date().getUTCFullYear();

/** Relative and explicit time phrases, deterministic. */
export function parseTime(q: string, year = CURRENT_YEAR()): { time: TimeAsk | null; explicit: boolean } {
  const lq = fold(q);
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
  if (/\b(last|past) decade\b/.test(lq)) return { time: { preset: "10Y" }, explicit: true };
  if (/\b(all time|historical(ly)?|long[- ]term|over time since records)\b/.test(lq)) return { time: { preset: "max" }, explicit: true };
  if ((m = lq.match(/\b(?:in|for|during) ((?:19|20)\d\d)\b/))) return { time: { from: m[1], to: m[1] }, explicit: true };
  if ((m = lq.match(/\b((?:19|20)\d\d)\b/)) && Number(m[1]) <= year) return { time: { from: m[1], to: m[1] }, explicit: true };
  return { time: null, explicit: false };
}

export function isHistorical(t: TimeAsk | null, year = CURRENT_YEAR()): boolean {
  return Boolean(t?.to && Number(t.to.slice(0, 4)) < year - 3);
}

export function parseTransform(q: string): Transform | null {
  const lq = fold(q);
  if (/\b(month over month|m\/m|monthly (percent(age)? )?change|monthly growth|month-to-month|quarterly (percent(age)? )?change|quarter over quarter)\b/.test(lq)) return "pct_change_period";
  if (/\b(year over year|year-over-year|yoy|y\/y|annual (percent(age)? )?change|12-month change|inflation rate|growth rate|growth)\b/.test(lq)) return "pct_change_yoy";
  if (/\binflation\b/.test(lq) && !/\b(index|cpi level)\b/.test(lq)) return "pct_change_yoy";
  if (/\b(indexed|index to|rebased|cumulative)\b/.test(lq)) return "index_first";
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

export function declineRules(q: string, gaz?: Gazetteer): { status: Intent["status"]; reason: string } | undefined {
  const lq = fold(q).trim();
  const ws = words(q);
  if (ws.join("").length < 2) return { status: "need_more", reason: DECLINE.vague };
  if (ws.every((w) => VAGUE.has(w) || STOP.has(w) || w.length < 2)) return { status: "need_more", reason: DECLINE.vague };
  if (/\b(forecasts?|predict(ion|ions|ed)?|projected for|will (be|go|rise|fall|increase|decrease)|going to (be|rise|fall)|next (year|month|quarter|decade)|in (20[3-9]\d))\b/.test(lq) &&
    !/\bprojections?\b/.test(lq)) return { status: "no_match", reason: DECLINE.forecast };
  if (/\bmy (neighbou?r|friend|boss|wife|husband|partner|mom|mother|dad|father|brother|sister|colleague|coworker|son|daughter|landlord)\b/.test(lq)) return { status: "no_match", reason: DECLINE.private };
  const name = q.match(/\b(?:of|for|about|earns?|makes?) ([A-Z][a-z]+ [A-Z][a-z]+)\b/);
  if (name && !(gaz?.find(name[1]).length) && !/^(Nova Scotia|New Brunswick|Prince Edward|British Columbia|Northwest Territories|Statistics Canada|Consumer Price|Labour Force)/.test(name[1]))
    return { status: "no_match", reason: DECLINE.private };
  if (/\b(weather|temperature|rainfall|snowfall|precipitation|humidity|forecast high)\b/.test(lq)) return { status: "no_match", reason: DECLINE.weather };
  if ((FOREIGN.test(lq) || FOREIGN_SHORT.test(q) || /^(the )?us\b|\b(in|for) the us\b/.test(lq)) && !FOREIGN_OK.test(lq) && !/\b(vs|versus|compared)\b.*\bcanada\b/.test(lq))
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
  if (/\b(how much|wages?|salary|salaries|earn|earnings|make|paid|pay|income)\b/.test(lq)) return /\bincome\b/.test(lq) ? "income (dollars)" : "earnings (dollars)";
  if (/\b(price|cost|costs|expensive)\b/.test(lq)) return "price";
  if (/\brate\b/.test(lq)) return "rate";
  if (/\b(how many|number of|count)\b/.test(lq)) return "count";
  if (/\b(median)\b/.test(lq)) return "median";
  if (/\b(average|mean)\b/.test(lq)) return "average";
  if (/\b(percent|percentage|share|proportion)\b/.test(lq)) return "percent";
  return null;
}

/** Deterministic intent (offline, or when the LLM call fails). */
export function heuristicIntent(q: string, gaz: Gazetteer): Intent {
  const lq = fold(q).trim();
  const base: Intent = {
    status: "chart", reason: "", search_phrases: [], topic: "", places: [], geo_scope: "national", time: null, historical: false,
    transform: "level", chart_type: null, is_comparison: false, compare: null, is_broad: false, requested_statistic: null,
    member_hints: [], caveat: null, source: "heuristic",
  };
  const dec = declineRules(q, gaz);
  if (dec) return { ...base, ...dec };
  const hits = gaz.find(q);
  const places = hits.map((h) => h.label);
  const { time } = parseTime(q);
  const sides = lq.split(/\s+(?:vs\.?|versus|compared (?:to|with)|against)\s+/);
  let content = ` ${lq} `;
  for (const h of hits) content = content.replace(new RegExp(`(?<![a-z0-9])${h.span.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`, "g"), " ");
  content = content.replace(/\b(?:19|20)\d\d\b/g, " ").replace(/\b(by|across|each|every|all) (the )?(provinces?|cmas?|cities|regions?|territor(y|ies)|metropolitan areas?)\b/g, " ")
    .replace(/\b(last|past|previous) (\d+|[a-z]+) (years?|decades?|months?)\b|\bsince (the )?(covid|pandemic)\b/g, " ")
    // Comparison words carry no topic (the sides are kept in `compare`); "Toronto vs Vancouver population" searches "population".
    .replace(/(?<![a-z0-9])(?:vs\.?|versus|compared (?:to|with))(?![a-z0-9])/g, " ").replace(/\s+/g, " ").trim()
    // Words left dangling where a place was removed: "population of" -> "population", "average rent in" -> "average rent".
    .replace(/(?:\s+(?:in|of|for|at|to|from|the|and|across))+$/, "").replace(/^(?:(?:in|of|for|at|the)\s+)+/, "");
  const ws = words(lq);
  const acr = ws.filter((w) => ACRONYM[w]).map((w) => ACRONYM[w]);
  if (/\br&d\b/.test(lq)) acr.push(ACRONYM["r&d"]);
  const syn = [...new Set(ws.filter((w) => SYN[w]).map((w) => SYN[w]))];
  const phrase = [content, ...acr].join(" ").replace(/\s+/g, " ").trim() || lq;
  const ct = tokens(content).filter((t) => !TRANSFORM_WORDS.has(t) && !TIME_WORDS.has(t));
  const compare = sides.length === 2 ? sides.map((s) => s.trim()) : null;
  return {
    ...base,
    search_phrases: [phrase, ...(syn.length ? [`${phrase} ${syn.join(" ")}`] : [])],
    topic: content,
    places,
    geo_scope: geoScope(lq, places),
    time, historical: isHistorical(time),
    transform: parseTransform(q) ?? "level",
    is_comparison: Boolean(compare) || places.length >= 2,
    compare,
    is_broad: ct.length <= 2 && !places.length && !acr.length && !compare && !/\d/.test(lq) && ws.length <= 2,
    requested_statistic: requestedStatistic(lq),
    member_hints: syn,
  };
}

// ---------------------------------------------------------------- LLM intent

const INTENT_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["status", "reason", "search_phrases", "topic", "places", "geo_scope", "time", "transform", "chart_type", "is_comparison",
    "compare_sides", "is_broad", "requested_statistic", "member_hints"],
  properties: {
    status: { type: "string", enum: ["chart", "no_match", "need_more"] },
    reason: { type: "string" },
    search_phrases: { type: "array", items: { type: "string" } },
    topic: { type: "string" },
    places: { type: "array", items: { type: "string" } },
    geo_scope: { type: "string", enum: ["national", "places", "by_province", "by_cma"] },
    time: {
      type: "object", additionalProperties: false, required: ["from", "to", "preset"],
      properties: {
        from: { type: ["string", "null"] }, to: { type: ["string", "null"] },
        preset: { type: ["string", "null"], enum: ["latest", "1Y", "2Y", "5Y", "10Y", "20Y", "max", null] },
      },
    },
    transform: { type: "string", enum: ["level", "pct_change_yoy", "pct_change_period", "index_first"] },
    chart_type: { type: "string", enum: ["auto", "line", "bar"] },
    is_comparison: { type: "boolean" },
    compare_sides: { type: "array", items: { type: "string" } },
    is_broad: { type: "boolean" },
    requested_statistic: { type: ["string", "null"] },
    member_hints: { type: "array", items: { type: "string" } },
  },
} as const;

export const INTENT_SYSTEM = `You turn a search box query into a plan for charting Statistics Canada data tables. Today is ${new Date().toISOString().slice(0, 10)}.
Return JSON only.

status:
- "chart": the query asks (even loosely) for a Canadian statistic that Statistics Canada could publish. Single topic words and acronyms ("housing", "energy", "jobs", "LFS", "CPI") are "chart".
- "no_match": not answerable with Statistics Canada tables. Always no_match for: causal "why" questions ("why did rent go up"); forecasts or predictions of the future; private records about a named person or one household; foreign countries' own statistics ("US unemployment rate", "inflation in Germany") — but Canadian trade, immigration or travel involving another country is "chart"; weather; how-to, service or advice questions ("how to file taxes", "how do I apply for EI").
- "need_more": too vague to pick any topic ("data", "stats", "numbers", one letter).
reason: one short sentence. For no_match say why, in plain words, and suggest what the user could ask instead when useful. For need_more say what is missing. For chart use at most 6 words.

search_phrases: 3 or 4 short phrases (2-8 words) in Statistics Canada table vocabulary for finding the table: official measure names, expanded acronyms (CPI -> consumer price index, EI -> employment insurance, NHPI -> new housing price index, GHG -> greenhouse gas emissions), member words ("average retail prices", "registered nurses", "motor vehicle theft", "police-reported crime"). Put the most literal phrase first. No place names, no years.
topic: the core measure in a few words, without place or time.
places: Canadian places named in the query, as written (provinces, territories, cities). Empty when none.
geo_scope: "by_province" when the user asks by/across provinces; "by_cma" for by city/metro area; "places" when places are named; else "national".
time: from/to as "YYYY" or "YYYY-MM" or null; preset among latest,1Y,2Y,5Y,10Y,20Y,max or null. Examples: "since covid" -> from "2020"; "since 2015" -> from "2015"; "last two years" -> preset "2Y"; "last 10 years" -> "10Y"; "last 50 years" -> from "${CURRENT_YEAR() - 50}"; "2008 to 2010" -> from "2008", to "2010"; "last year" -> preset "2Y"; nothing said -> all null.
transform: "pct_change_yoy" for growth, year-over-year change, or inflation; "pct_change_period" for month-over-month or quarter-over-quarter change; "index_first" for indexed comparisons; else "level".
chart_type: "bar" for comparisons across places or categories at one time ("by province"), "line" for trends, else "auto".
is_comparison: true for "A vs B", "compare A and B", or several places. compare_sides: the two or more sides as written, else [].
is_broad: true for a one- or two-word topic with no specific measure ("housing", "health care", "energy").
requested_statistic: the statistic asked for ("average price", "rate", "median income in dollars", "number of people", "hourly wages") or null.
member_hints: words as Statistics Canada member labels would write them ("15 to 24 years", "65 years and over", "Women+", "Registered nurses", "Milk, 1 litre"). Empty when none.`;

interface RawIntent {
  status: Intent["status"]; reason: string; search_phrases: string[]; topic: string; places: string[]; geo_scope: GeoScope;
  time: { from: string | null; to: string | null; preset: TimePreset | null }; transform: Transform; chart_type: "auto" | "line" | "bar";
  is_comparison: boolean; compare_sides: string[]; is_broad: boolean; requested_statistic: string | null; member_hints: string[];
}

const timeRx = /^\d{4}(-\d{2})?$/;

export async function llmIntent(q: string, gaz: Gazetteer, signal?: AbortSignal): Promise<{ intent: Intent; usage: LlmUsage }> {
  const { value: r, usage } = await chatJson<RawIntent>({
    model: MODELS.intent, system: INTENT_SYSTEM, user: q.slice(0, 500), schemaName: "intent", schema: INTENT_SCHEMA,
    timeoutMs: Number(process.env.STATCAN_INTENT_TIMEOUT_MS) || 5000, signal, maxTokens: 500,
  });
  const h = heuristicIntent(q, gaz);
  // Places: canonical labels from the gazetteer, from the raw query first, then from what the model read.
  const places = [...h.places];
  for (const p of r.places ?? []) for (const hit of gaz.find(p)) if (!places.includes(hit.label)) places.push(hit.label);
  const rules = parseTime(q);
  let time: TimeAsk | null = null;
  if (rules.explicit) time = rules.time;
  else if (r.time && (r.time.from || r.time.to || r.time.preset)) {
    time = {};
    if (r.time.from && timeRx.test(r.time.from)) time.from = r.time.from;
    if (r.time.to && timeRx.test(r.time.to)) time.to = r.time.to;
    if (r.time.preset && !time.from) time.preset = r.time.preset;
    if (!time.from && !time.to && !time.preset) time = null;
  }
  const phrases = [...new Set((r.search_phrases ?? []).map((s) => s.trim()).filter(Boolean))].slice(0, 4);
  let status = r.status;
  let reason = (r.reason ?? "").trim();
  // Deterministic gate wins on hard refusals the model may miss, and never refuses a real topic for vagueness.
  const dec = declineRules(q, gaz);
  if (status === "chart" && dec && dec.status === "no_match") { status = "no_match"; reason = dec.reason; }
  if (status === "need_more" && !dec && phrases.length && !words(q).every((w) => VAGUE.has(w) || STOP.has(w))) status = "chart";
  if (status !== "chart" && !reason) reason = dec?.reason ?? (status === "need_more" ? DECLINE.vague : "No Statistics Canada table answers this question.");
  const transform = parseTransform(q) ?? (["level", "pct_change_yoy", "pct_change_period", "index_first"].includes(r.transform) ? r.transform : "level");
  const lq = fold(q);
  const scope = geoScope(lq, places) !== "national" ? geoScope(lq, places) : places.length ? "places" : r.geo_scope === "by_province" || r.geo_scope === "by_cma" ? r.geo_scope : "national";
  return {
    usage,
    intent: {
      status, reason,
      search_phrases: phrases.length ? [h.search_phrases[0] ?? q, ...phrases.filter((p) => fold(p) !== fold(h.search_phrases[0] ?? ""))].slice(0, 5) : h.search_phrases,
      topic: r.topic?.trim() || h.topic,
      places,
      geo_scope: scope,
      time, historical: isHistorical(time),
      transform,
      chart_type: r.chart_type === "auto" ? null : r.chart_type,
      is_comparison: Boolean(r.is_comparison) || h.is_comparison,
      compare: h.compare ?? (r.compare_sides?.length >= 2 ? r.compare_sides.slice(0, 4) : null),
      is_broad: Boolean(r.is_broad) && !places.length && !h.compare,
      requested_statistic: r.requested_statistic ?? h.requested_statistic,
      member_hints: [...new Set([...(r.member_hints ?? []), ...h.member_hints])].slice(0, 8),
      caveat: null,
      source: "openai",
    },
  };
}

export async function understand(q: string, gaz: Gazetteer, signal?: AbortSignal): Promise<{ intent: Intent; usage?: LlmUsage; error?: string }> {
  if (!hasOpenAi()) return { intent: heuristicIntent(q, gaz) };
  try {
    return await llmIntent(q, gaz, signal);
  } catch (e) {
    if (signal?.aborted) throw e;
    return { intent: heuristicIntent(q, gaz), error: (e as Error).message, usage: (e as { usage?: LlmUsage }).usage };
  }
}

export const isProvince = (label: string) => PROVINCES.includes(label);

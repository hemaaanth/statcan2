/**
 * U2E step 2: pick_and_bind. One model call sees the top K candidate cards (by short id c0..c11, never PID digits) with
 * their matched member coordinates (d<dim>=m<member>) and returns the action (chart, clarify, refuse), the table, the
 * member picks for that table, gap fills for place / time / transform, and 3-4 alternative ids.
 * Strict guard: only shown ids and shown coordinates are accepted; anything else is dropped and recorded.
 */
import type { TableDoc } from "./backend.ts";
import { livingCostInDollars, SYN, TIME_ASK, withoutPriceIdiom, type Intent } from "./intent.ts";
import { chatJson, DEFAULT_MODEL, hasOpenAi, llmErrorCode, MODELS, type LlmUsage } from "./openai.ts";
import { docHasPlace, freshness, tokensOf } from "./hybrid.ts";
import { fold, tokens } from "./text.ts";
import type { Coord } from "./memindex.ts";
import { tierPenalty } from "./enrich.ts";

export interface Pick {
  primary: string | null;
  secondary: string | null;
  alternatives: { pid: string; angle: string }[];
  /** PIDs in the order to try: primary first, then the rest of the shown list. */
  order: string[];
  dropped: string[];
  none: boolean;
  source: "openai" | "rerank";
  reason?: string;
  /** U2B: reranked candidate list (top 30/50) when a reranker reordered beyond the shown slate; the engine uses it for retries and alternatives. */
  reranked?: string[];
  note?: string;
  /** U2B: calibrated top relevance (0-1) of the chosen table. */
  score?: number;
}

/** Member labels most related to the query, for one candidate (from the catalog text, no cube fetch). */
export function topMembers(d: TableDoc, q: string, n = 8): string[] {
  // Words the table title already says are not repeated through members ("gas" would surface "Natural gas" in a GHG table).
  const title = new Set(tokens(d.search_title || d.title));
  const qt = new Set(tokens(q).filter((t) => !title.has(t)));
  if (!qt.size) return [];
  const seen = new Set<string>();
  const scored: [number, string][] = [];
  for (const raw of d.search_members.split(" | ")) {
    const l = raw.trim();
    if (!l || seen.has(l)) continue;
    seen.add(l);
    if (seen.size > 4000) break;
    const lt = tokens(l);
    const hit = lt.filter((t) => qt.has(t)).length;
    if (hit) scored.push([hit / Math.sqrt(lt.length || 1), l]);
  }
  return scored.sort((a, b) => b[0] - a[0]).slice(0, n).map(([, l]) => l.slice(0, 80));
}

/** Category phrases (from the reading) a candidate does not contain anywhere (title, dimensions, members). */
export function missingWords(d: TableDoc, phrases: string[]): string[] {
  const have = tokensOf(d);
  return phrases.filter((w) => {
    const ts = tokens(w).filter((t) => !PICK_GENERIC.has(t) && !/^\d+$/.test(t));
    // A general synonym found in full counts as present ("youth" -> "15 to 24 years").
    const syn = w.toLowerCase().split(/\s+/).map((x) => SYN[x]).filter(Boolean);
    if (syn.some((x) => tokens(x).every((t) => have.has(t)))) return false;
    return ts.length > 0 && !ts.some((t) => have.has(t));
  });
}

/**
 * U2C: matched member coordinates as card text ("dimension: member [parent] (discontinued)").
 * U2E: with `ids`, each coordinate starts with "d<dim>=m<member>" so the model can bind it.
 */
export function coordText(cs: Coord[] | undefined, ids = false): string {
  if (!cs?.length) return "";
  return cs.map((c) => `${ids ? `d${c.dimId}=m${c.memberId} ` : ""}${c.dimName}: ${c.label.slice(0, 70)}${c.path ? ` [${c.path.split(" > ").slice(-1)[0].slice(0, 40)}]` : ""}${c.terminated ? " (discontinued)" : ""}`)
    .join("; ");
}

export function describe(d: TableDoc, q: string, places: string[], words: string[] = [], coords?: Coord[], ids = false): string {
  const fresh = freshness(d);
  const status = d.archived !== "2" ? "archived (no longer updated)" : d.family === "census_2021" ? "2021 Census snapshot"
    : fresh >= 0.6 ? "current" : "active but stale";
  const levels = d.place_levels.length ? d.place_levels.join("/") : "?";
  const geo = places.length ? `; places found: ${places.filter((p) => docHasPlace(d, p)).join(", ") || "none"}`
    : d.place_levels.length && !d.place_levels.includes("country") ? "; no Canada total" : "";
  const survey = d.surveys.length ? ` | survey: ${d.surveys.slice(0, 2).join("; ").slice(0, 90)}` : "";
  const matched = coordText(coords, ids);
  const mem = matched ? [] : topMembers(d, q, 5);
  // A phrase with a matched coordinate is not missing ("youth" matched "Age group: 15 to 24 years").
  const miss = missingWords(d, words).filter((w) => !coords?.some((c) => c.phrase.toLowerCase() === w.toLowerCase()));
  const tier = TIER_TEXT[d.tier ?? ""];
  const notFor = notForText(d);
  const split = unaskedSplits(d, q);
  const meas = measuresText(d, q);
  const pop = populationOf(d);
  return `${d.search_title || d.title} | ${d.frequency || "?"} ${d.period_min.slice(0, 4)}-${d.period_max.slice(0, 7)} (${status})${survey}` +
    ` | units: ${d.unit_families.join(", ") || "?"}${meas ? ` | measures: ${meas}` : ""}${pop ? ` | population: ${pop}` : ""} | geography: ${levels}${geo}` +
    `${matched ? ` | matched series: ${matched}` : ""}${mem.length ? ` | matching members: ${mem.join("; ")}` : ""}${miss.length ? ` | lacks: ${miss.join(", ")}` : ""}` +
    `${split.length ? ` | split by: ${split.join(", ")}` : ""}${tier ? ` | scope: ${tier}` : ""}${notFor ? ` | not for: ${notFor}` : ""}`;
}

/**
 * U2D: what the table measures (measure-dimension labels, query-matching ones first), so offered wages vs employee wages
 * or debt holders vs all families are visible on the card. Off with STATCAN_CARD_MEASURES=0.
 */
export function measuresText(d: TableDoc, q: string): string {
  if (process.env.STATCAN_CARD_MEASURES === "0" || !d.measures?.length) return "";
  const qt = new Set(tokens(q));
  const hit = (l: string) => tokens(l).filter((t) => qt.has(t)).length;
  // One label tells the picker nothing the title does not. Otherwise: the query-matching labels first, then the first
  // label (the table's lead measure), at most 3, short; this keeps the slate small (cost) but shows what each table counts.
  if (d.measures.length < 2) return "";
  const ms = d.measures.map((l, i) => ({ l, i, h: hit(l) })).sort((a, b) => b.h - a.h || a.i - b.i);
  const n = Math.max(2, Math.min(3, ms.filter((m) => m.h > 0).length + 1));
  return ms.slice(0, n).map((m) => m.l.slice(0, 45)).join("; ") + (d.measures.length > n ? "; ..." : "");
}

/** U2D: the population a title names ("... for employees paid by the hour", "... among persons aged 15+"), from title grammar. */
export function populationOf(d: TableDoc): string {
  if (process.env.STATCAN_CARD_MEASURES === "0") return "";
  const m = /\b(?:for|among)\s+([^,;()]{3,70})/i.exec(d.title);
  if (!m) return "";
  const p = m[1].trim();
  // "for Canada, provinces..." and "for selected ..." are geography or scope words, not a population.
  return /^(canada|provinces?|territories|selected|all|the\s+(?:year|period|month)|\d)/i.test(p) ? "" : p;
}

/** Frequency and period words: the chart aggregates or samples any frequency, so these "not for" notes mislead. */
const FREQ_NOTE = /\b(annual|annually|yearly|monthly|quarterly|weekly|daily|frequency|historical|long[- ]term|time series|trend)\b/i;
/** U2C: the LLM "not for" notes minus frequency/period claims (any table covers any period it spans). */
export function notForText(d: TableDoc): string {
  return (d.not_for ?? []).filter((x) => !FREQ_NOTE.test(x)).slice(0, 3).join("; ").slice(0, 160);
}

/** Splits that always carry a total member (gender, sex, age) or name the time axis or price basis are not narrowing. */
const SPLIT_SKIP = /^(gender|sex|age|age groups?|tax year|year|reference period|\d{4} constant dollars|constant dollars|current dollars|canada|provinces?|territories|regions?|census|economic regions?|health regions?|cmas?|metropolitan|selected|annual|monthly|quarterly|weekly|daily|seasonally|unadjusted|inactive|terminated|current|constant|chained)\b/i;
/**
 * U2C: breakdowns named in the title ("... by educational attainment, annual") whose words the query never uses. Read from
 * the live title, so new tables get it with no curation. The picker prefers tables without unasked splits.
 */
export function unaskedSplits(d: TableDoc, q: string): string[] {
  const t = d.title;
  const at = t.search(/\bby\s/i);
  if (at < 0) return [];
  const qt = new Set(tokens(q));
  return t.slice(at + 3).split(/,|\band\b/i).map((x) => x.replace(/^\s*(by|and)\s+/i, "").trim())
    .filter((x) => x && !SPLIT_SKIP.test(x) && tokens(x).length && !tokens(x).some((w) => qt.has(w))).slice(0, 3);
}

export const PICK_MAX_TOKENS = 150;
/** Measure and statistic words: whether a table "lacks" them is the measure rule's job, not a missing category. */
export const PICK_GENERIC = new Set(tokens(`total all level value amount average mean median rate rates percent share estimate estimates annual monthly
  quarterly weekly yearly seasonally adjusted people person persons population count spend spending cost costs price prices expensive cheap
  index indexed growth change number many much`));

interface RawPick { primary: string; secondary: string | null; alternatives: { id: string; angle: string }[]; reason: string }

/** Deterministic guard: map ids back to PIDs; drop anything not in the shown list. */
export function guardPick(raw: RawPick, shown: string[]): Pick {
  const dropped: string[] = [];
  const id = (x: string | null | undefined): string | null => {
    if (!x) return null;
    const s = x.trim();
    if (fold(s) === "none") return null;
    const m = /^c(\d{1,2})$/i.exec(s);
    const pid = m ? shown[Number(m[1])] : shown.includes(s) ? s : undefined;
    if (!pid) { dropped.push(s); return null; }
    return pid;
  };
  const none = fold(raw.primary ?? "") === "none";
  const primary = id(raw.primary);
  let secondary = id(raw.secondary);
  if (secondary === primary) secondary = null;
  const alternatives: { pid: string; angle: string }[] = [];
  for (const a of raw.alternatives ?? []) {
    const pid = id(a.id);
    if (pid && pid !== primary && !alternatives.some((x) => x.pid === pid)) alternatives.push({ pid, angle: (a.angle ?? "").trim().slice(0, 60) });
  }
  // Retry order after the primary keeps rerank order: it preserves the query better than the "angle" alternatives.
  const order = primary ? [primary, ...shown.filter((p) => p !== primary)] : [...shown];
  return { primary, secondary, alternatives: alternatives.slice(0, 5), order, dropped, none: none && !primary, source: "openai", reason: raw.reason };
}

export function rerankPick(shown: string[]): Pick {
  return { primary: shown[0] ?? null, secondary: null, alternatives: shown.slice(1, 6).map((pid) => ({ pid, angle: "" })), order: [...shown], dropped: [],
    none: false, source: "rerank" };
}

export const TIER_TEXT: Record<string, string> = { historical_archived: "discontinued or stale table", census_snapshot: "2021 Census snapshot",
  specialized_survey: "special business conditions survey", criminal_court_cases: "court case statistics",
  specialized_program_ei: "Employment Insurance program data", job_vacancies: "job vacancy survey", sector_economic_account: "sector satellite account" };

const env = (k: string, d: number) => { const v = Number(process.env[k]); return Number.isFinite(v) && process.env[k] !== "" && process.env[k] !== undefined ? v : d; };

/** U2D: unit family the query asks for in its own words (unit grammar, not a topic list). */
export function askedFamily(q0: string, intent: Intent): string | null {
  const q = withoutPriceIdiom(q0); // "cost of living" asks for the CPI, an index
  const t = `${q} ${intent.requested_statistic ?? ""}`.toLowerCase();
  if (/\bindex\b|\bcpi\b/.test(t)) return "index";
  if (TIME_ASK.test(q) && /\b(time|hours?|minutes?|how long|duration)\b/.test(t)) return "time";
  if (/\b(rate|percent(age)?|share|proportion)\b|%/.test(q.toLowerCase())) return null; // rate vs percent families are mixed
  if (livingCostInDollars(q)) return "currency"; // "living expenses in CAD": the same check that keeps the idiom in dollars
  if (/\$|\b(dollars?|wages?|salar\w*|earnings?|income|prices?|costs?|rent|spending|expenditures?|revenue|debt)\b/.test(q.toLowerCase())) return "currency";
  return null;
}

/**
 * U2D reserve promotion: the slate is the top K of the hybrid order. When no slate table has the unit the query asks for,
 * or a deeper table covers more of the query's own content words than every slate table, the best such table takes
 * the last slate slot (one swap at most). Off with STATCAN_PROMOTE=0.
 */
export function promote(q: string, intent: Intent, order: string[], K: number, docs: Map<string, TableDoc>, coords: Map<string, Coord[]>):
  { slate: string[]; promoted?: string } {
  const slate = order.slice(0, K);
  if (process.env.STATCAN_PROMOTE === "0" || order.length <= K) return { slate };
  const deep = order.slice(K, env("STATCAN_PROMOTE_DEPTH", 30)).filter((pid) => docs.has(pid));
  const fam = askedFamily(q, intent);
  const famOk = (pid: string) => !fam || (docs.get(pid)!.unit_families ?? []).includes(fam);
  const qt = [...new Set(tokens(`${withoutPriceIdiom(q)} ${intent.member_hints.join(" ")}`))].filter((t) => !PICK_GENERIC.has(t) && !/^\d+$/.test(t) && t.length > 2);
  const cover = (pid: string) => {
    const d = docs.get(pid)!;
    const have = new Set(tokens(`${d.title} ${(d.measures ?? []).join(" ")} ${d.search_aliases ?? ""} ${(coords.get(pid) ?? []).map((c) => c.label).join(" ")}`));
    return qt.filter((t) => have.has(t)).length;
  };
  const best = Math.max(0, ...slate.filter((p) => docs.has(p)).map(cover));
  let pick: string | undefined;
  if (fam && !slate.some((p) => docs.has(p) && famOk(p))) pick = deep.filter(famOk).sort((a, b) => cover(b) - cover(a) || deep.indexOf(a) - deep.indexOf(b))[0];
  if (!pick && qt.length >= 2) {
    const c = deep.filter(famOk).map((pid) => ({ pid, c: cover(pid) })).filter((x) => x.c > best && x.c >= 2).sort((a, b) => b.c - a.c)[0];
    pick = c?.pid;
  }
  if (!pick) return { slate };
  return { slate: [...slate.slice(0, K - 1), pick], promoted: pick };
}

/**
 * Basic topic relevance of one table to the query: the table's title, subjects, measures or aliases share at least one
 * content word with the query, its topic or its expanded phrases (places, numbers and measure words aside). A query with no content word left
 * passes. Used before showing a lone alternative as the answer; general word overlap, no table list.
 */
export function topicRelevant(d: TableDoc | undefined, q: string, intent: Intent): boolean {
  if (!d) return false;
  const placeT = new Set(intent.places.flatMap((p) => tokens(p)));
  // The expanded phrases and hints carry acronym expansions and topic synonyms ("nhpi", "jobs" -> labour force).
  const qt = [...new Set(tokens(`${withoutPriceIdiom(q)} ${intent.topic} ${intent.search_phrases.join(" ")} ${intent.member_hints.join(" ")}`))]
    .filter((t) => !PICK_GENERIC.has(t) && !placeT.has(t) && !/^\d+$/.test(t) && t.length > 2);
  if (!qt.length) return true;
  const have = new Set(tokens(`${d.title} ${d.search_title} ${d.subjects.join(" ")} ${(d.measures ?? []).join(" ")} ${d.search_aliases ?? ""}`));
  return qt.some((t) => have.has(t));
}

/**
 * U2C scope guard (deterministic, from the rule-based tier): a narrow-scope primary (court cases, a benefit program, a
 * sector account, job vacancies, a business conditions survey, an archived table) whose scope the query does not name
 * gives way to the best-ranked headline candidate that has a matched series. The model's choice moves to second place.
 */
export function scopeGuard(pick: Pick, q: string, docs: Map<string, TableDoc>, coords: Map<string, Coord[]>): Pick {
  if (!pick.primary || process.env.STATCAN_SCOPE_GUARD === "0") return pick;
  const d = docs.get(pick.primary);
  if (!d || tierPenalty(d, q) === 0) return pick;
  const head = [...pick.alternatives.map((a) => a.pid), ...pick.order.slice(0, 6)].find((pid) => {
    const x = docs.get(pid);
    return pid !== pick.primary && x && (x.tier ?? "").startsWith("headline") && x.archived === "2" && (coords.get(pid) ?? []).some((c) => !c.terminated);
  });
  if (!head) return pick;
  const order = [head, pick.primary, ...pick.order.filter((p) => p !== head && p !== pick.primary)];
  return { ...pick, primary: head, order, alternatives: [{ pid: pick.primary, angle: "" }, ...pick.alternatives.filter((a) => a.pid !== head)].slice(0, 5),
    note: `scope guard: ${pick.primary} (${d.tier}) -> ${head}` };
}

// ---------------------------------------------------------------- U2E: one pick_and_bind call

export type BindAction = "chart" | "clarify" | "refuse";
export const BIND_TRANSFORMS = ["level", "pct_change_yoy", "pct_change_period", "index_first"] as const;

/** What the model returned, after the id guard: PIDs and coordinate ids only from what was shown. */
export interface Bind {
  action: BindAction;
  pick: Pick;
  /** Member picks for the chosen table: dimension id -> member ids, each one a shown coordinate of that table. */
  members: Map<number, number[]>;
  geo: string | null;
  transform: (typeof BIND_TRANSFORMS)[number] | null;
  since: string | null;
}

const BIND_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["action", "pid", "geo", "transform", "since", "member_picks", "alt_pids", "reason"],
  properties: {
    action: { type: "string", enum: ["chart", "clarify", "refuse"] },
    pid: { type: "string" },
    geo: { type: ["string", "null"] },
    transform: { type: "string", enum: ["none", ...BIND_TRANSFORMS] },
    since: { type: ["string", "null"] },
    member_picks: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["dim", "members"],
        properties: { dim: { type: "string" }, members: { type: "array", items: { type: "string" } } } },
    },
    alt_pids: { type: "array", items: { type: "string" } },
    reason: { type: "string" },
  },
} as const;

export const BIND_MAX_TOKENS = 220;

// Generic rules only: no example comes from the evaluation queries.
export const BIND_SYSTEM = `You answer a search query with one Statistics Canada table and its series. You get the query, a short reading
of it, and candidates c0, c1, ... Use ONLY listed ids. Return JSON.
action: "chart" when a candidate publishes the query's main measure; "clarify" when none does exactly (alt_pids then lists
the closest); "refuse" only for data Statistics Canada does not publish (another country's own statistics, a non-statistical
topic, a pure "why" question).
pid: the best candidate id ("none" unless action is chart).
- It must publish the measure asked: average or median dollar prices (not a price index) only when the query asks for an
  average, median or dollar price; dollars for pay or income, counts for "how many", rates for "rate", time units for time
  spent. A general ask about prices or price changes ("X prices", "cost of living") accepts the official price index of X
  (consumer, housing, product price index) as the chart; never refuse or clarify it for being an index.
  "lacks: X" means the table has no category or place X.
- Prefer the economy-wide, all-population table of the primary survey over a narrow program, sector or sub-population
  (benefit program, court cases, one industry, one worker type) unless the query asks for it. "scope: X" marks such a table.
- Prefer current tables over archived ones; every named place; a Canada total when no place is named; seasonally adjusted;
  monthly or quarterly over annual unless annual detail is asked. Prefer estimates over a census snapshot unless the census
  is asked. Avoid "split by: X" (a breakdown the query never mentions) and "not for: X" questions.
- Growth or change questions: the plain level series (the chart computes change), never a "percent change" or "contributions" table.
member_picks: for the chosen table only, the matched series to plot: [{dim:"d<N>", members:["m<M>", ...]}] using ONLY the
"d<N>=m<M>" ids on its card. Pick the asked measure and category; for a comparison, every compared side in ONE dimension.
Omit dimensions the query does not narrow (the total is kept). Never pick a percent-change member for a level series.
geo, since, transform: only what the query says that the reading does not already give; else null ("none" for transform). geo: a place name or
"provinces" / "cities". since: "YYYY" or "YYYY-MM". transform: pct_change_yoy, pct_change_period, index_first, level, or "none".
alt_pids: 3-4 other ids that answer from a different table or angle (same place and time). reason: at most 10 words.`;

interface RawBind {
  action: BindAction; pid: string; geo: string | null; transform: string | null; since: string | null;
  member_picks: { dim: string; members: string[] }[]; alt_pids: string[]; reason: string;
}

/** The reading the model sees (rule-parsed: place, time, transform, comparison). */
export function readingOf(intent: Intent): string {
  return [
    `topic: ${intent.topic}`, intent.requested_statistic && `statistic asked: ${intent.requested_statistic}`,
    intent.places.length && `places: ${intent.places.join(", ")}`, intent.geo_scope !== "national" && `geography: ${intent.geo_scope}`,
    intent.compare && `compare: ${intent.compare.join(" | ")}`, intent.is_broad && "broad topic: pick the headline table",
    intent.transform && intent.transform !== "level" && `change asked (${intent.transform}): the chart computes it from the plain level series`,
    intent.time && `time asked: ${intent.time.ago ? `change since ${intent.time.ago} months before the latest period` : intent.time.preset ?? `${intent.time.from ?? ""}..${intent.time.to ?? ""}`}; monthly or quarterly data covers any year range`,
  ].filter(Boolean).join("\n");
}

/** One candidate card: the grounded description with coordinate ids, plus the top aliases. No PID digits. */
export function bindCard(d: TableDoc, q: string, intent: Intent, words: string[], coords: Coord[] | undefined): string {
  const al = (d.search_aliases ?? "").split(" | ").filter(Boolean).slice(0, 4).map((a) => a.slice(0, 50)).join("; ");
  return `${describe(d, `${intent.topic} ${intent.member_hints.join(" ")} ${q}`, intent.places, words, coords, true)}${al ? ` | also called: ${al}` : ""}`;
}

/** Map the model's "d3"/"m12" (or bare numbers) to the coordinates shown for the chosen table; drop the rest. */
export function guardMembers(raw: RawBind["member_picks"], shownCoords: Coord[], dropped: string[]): Map<number, number[]> {
  const out = new Map<number, number[]>();
  const num = (x: unknown) => { const m = /(\d+)\s*$/.exec(String(x ?? "").trim()); return m ? Number(m[1]) : NaN; };
  for (const { dim, members } of raw ?? []) {
    const d = num(dim);
    for (const x of members ?? []) {
      // "d3=m12" in a members list is accepted too.
      const pair = /d(\d+)\s*=\s*m(\d+)/i.exec(String(x));
      const dd = pair ? Number(pair[1]) : d;
      const mm = pair ? Number(pair[2]) : num(x);
      if (!shownCoords.some((c) => c.dimId === dd && c.memberId === mm)) { dropped.push(`d${dim}:${x}`); continue; }
      const l = out.get(dd) ?? [];
      if (!l.includes(mm)) l.push(mm);
      out.set(dd, l);
    }
  }
  return out;
}

/** Guard the raw answer: ids back to PIDs, coordinates back to (dim, member), enums checked. */
export function guardBind(raw: RawBind, shown: string[], coords: Map<string, Coord[]>): Bind {
  const base = guardPick({ primary: raw.action === "chart" ? raw.pid : "none", secondary: null,
    alternatives: (raw.alt_pids ?? []).map((id) => ({ id, angle: "" })), reason: raw.reason }, shown);
  const action: BindAction = raw.action === "refuse" || raw.action === "clarify" ? raw.action : base.primary ? "chart" : "clarify";
  const members = base.primary ? guardMembers(raw.member_picks, coords.get(base.primary) ?? [], base.dropped) : new Map<number, number[]>();
  const tr = (BIND_TRANSFORMS as readonly string[]).includes(raw.transform ?? "") ? raw.transform as Bind["transform"] : null;
  const since = /^\d{4}(-\d{2})?$/.test(String(raw.since ?? "").trim()) ? String(raw.since).trim() : null;
  const geo = String(raw.geo ?? "").trim() || null;
  return { action, pick: { ...base, none: action !== "chart" }, members, geo: geo && fold(geo) !== "null" ? geo : null, transform: tr, since };
}

/** The OpenAI model to retry on when a Groq / Cerebras bind call fails (null: no OpenAI key, or the bind model is OpenAI). */
export function bindFallbackModel(model: string): string | null {
  if (!/^(groq|cerebras):/.test(model) || !process.env.OPENAI_API_KEY || process.env.STATCAN_BIND_FALLBACK === "0") return null;
  return process.env.STATCAN_BIND_FALLBACK_MODEL || DEFAULT_MODEL;
}

/**
 * U2E: the single model call. Falls back to the rerank order (action chart, no member picks) when no key is set or the
 * call fails; the deterministic member selection then binds the table.
 */
export async function pickAndBind(q: string, intent: Intent, slate: string[], docs: Map<string, TableDoc>, coords: Map<string, Coord[]>,
  signal?: AbortSignal): Promise<{ bind: Bind; usage?: LlmUsage; failed?: LlmUsage; error?: string; cards: string[] }> {
  const fallback = (): Bind => ({ action: "chart", pick: rerankPick(slate), members: new Map(), geo: null, transform: null, since: null });
  const placeL = new Set(intent.places.map((p) => fold(p)));
  const words = [...new Set([...intent.member_hints, ...(intent.places.length < 2 ? intent.compare ?? [] : [])])]
    .filter((h) => !placeL.has(fold(h))).slice(0, 6);
  const cards = slate.map((pid, i) => `c${i}: ${bindCard(docs.get(pid)!, q, intent, words, coords.get(pid))}`);
  if (!hasOpenAi() || process.env.STATCAN_BIND === "0" || slate.length === 0) return { bind: fallback(), cards };
  const ask = (model: string) => chatJson<RawBind>({
    model, system: BIND_SYSTEM, user: `Query: ${q.slice(0, 300)}\n${readingOf(intent)}\n\nCandidates:\n${cards.join("\n")}`,
    schemaName: "pick_and_bind", schema: BIND_SCHEMA, timeoutMs: Number(process.env.STATCAN_BIND_TIMEOUT_MS) || 5000, signal,
    maxTokens: BIND_MAX_TOKENS, label: "pick_and_bind",
  });
  let failed: LlmUsage | undefined;
  try {
    let call: Awaited<ReturnType<typeof ask>>;
    try {
      call = await ask(MODELS.bind);
    } catch (e) {
      // Cerebras (or Groq) failed: one retry on OpenAI when its key is set.
      const fb = bindFallbackModel(MODELS.bind);
      if (signal?.aborted || !fb) throw e;
      failed = (e as { usage?: LlmUsage }).usage;
      call = await ask(fb);
    }
    const { value, usage } = call;
    const b = guardBind(value, slate, coords);
    if (b.action === "chart") {
      const g = scopeGuard(b.pick, q, docs, coords);
      // The scope guard moved the primary: the member picks were for the other table.
      if (g.primary !== b.pick.primary) b.members = new Map();
      b.pick = g;
    }
    // An invalid chart id: rerank order, keep the drop record.
    if (b.action === "chart" && !b.pick.primary) return { bind: { ...fallback(), pick: { ...rerankPick(slate), dropped: b.pick.dropped } }, usage, failed, cards };
    return { bind: b, usage, failed, cards };
  } catch (e) {
    if (signal?.aborted) throw e;
    return { bind: fallback(), error: llmErrorCode(e), usage: (e as { usage?: LlmUsage }).usage, failed, cards };
  }
}

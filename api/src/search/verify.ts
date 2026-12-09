/**
 * U2D verifier: checks a rendered view against the reading before it is shown. Five checks, all general (no query or
 * table lists): unit/statistic, growth transform, geography, comparison coverage, freshness. A hard issue means the chart
 * answers a different question; the engine then tries one more candidate, and offers verified alternatives otherwise.
 */
import type { CubeInfo, ViewResult } from "../spec.ts";
import { livingCostInDollars, TIME_ASK, withoutPriceIdiom, type Intent } from "./intent.ts";
import { CHANGE, distinctSides, isGeo } from "./members.ts";
import { tokens } from "./text.ts";
import type { Freshness } from "./validate.ts";

export interface VerifyIssue { check: "unit" | "transform" | "geography" | "comparison" | "freshness"; hard: boolean; text: string }

const DOLLAR_ASK = /\b(dollars?|earnings?|income|wages?|salar\w*|pay|cost|costs|spending|spend|expenditures?|revenue)\b/;
/** Statistics derived from dollars that are not themselves in dollars. */
const NOT_DOLLARS = /\b(inequality|gini|index|growth|change|ratio|distribution|quintiles?|deciles?|low|poverty|rate|percent\w*|share|proportion|number|count)\b/;
const RATE_ASK = /\b(rate|percent|percentage|share|proportion)\b/;
const COUNT_ASK = /\b(count|how many|number of)\b/;
const RATE_SAID = /rate|percent|%|per |ratio|proportion|share|per cent/i;
/** "spend" is a time verb when the query names a time unit ("time spent on housework"). */
const SPEND_VERB = /\b(spend|spends|spending|spent)\b/g;
/** An explicit time-spent ask ("how much time do Canadians spend on housework", "hours spent commuting"). Time words that
 * are not a duration ("over time", "full-time") are dropped first, so "spending on food over time" stays a dollar ask. */
const NOT_DURATION = /\b(?:over|across|through) time\b|\b(?:full|part|first|real|same|any|some|at the) ?-?time\b|\btime series\b/g;
const TIME_SPENT = /\b(?:spen[dt]\w*|devot\w*)\b[^.?!]*\b(?:time|hours?|minutes?|mins?)\b|\b(?:time|hours?|minutes?|mins?)\b[^.?!]*\bspen[dt]\w*|\bhow long\b/;
/** A series measured in time: the time unit family, or an unclassified unit that names a duration ("Average minutes per day").
 * "Dollars per year" or "Persons" never count as time. */
const DURATION_UNIT = /\b(hours?|minutes?|seconds?|days?|weeks?|months?|years?|duration)\b/i;
const timeUnit = (s: { unit_family?: string | null; unit?: string | null }) =>
  s.unit_family === "time" || ((!s.unit_family || s.unit_family === "other") && DURATION_UNIT.test(s.unit ?? ""));
/** A duration word ("average duration of housework", "hours worked", "minutes commuting") asks for a time unit, unless it
 * counts something else ("number of people working") or names a threshold band ("40 hours or more"). */
const DURATION_WORD = /\b(?:duration|hours?|hrs|minutes?|mins?)\b/;
const NOT_DURATION_ASK = /\b(?:number of|how many|count of|share of|percent(?:age)? of|proportion of) (?!hours?\b|hrs\b|minutes?\b|mins?\b)|\b\d+(?:\.\d+)? (?:or more )?(?:hours?|hrs|minutes?|mins?)\b/;
export const timeSpentAsk = (q: string) => {
  const lq = q.toLowerCase().replace(NOT_DURATION, " ");
  // The count or threshold guard comes first: "number of people who spend 40 hours or more" asks for people.
  return !NOT_DURATION_ASK.test(lq) && (TIME_SPENT.test(lq) || DURATION_WORD.test(lq));
};

/** Last non-null date of a series (end of period when given). */
function lastOf(points: (string | number | null)[][]): string | null {
  let last: string | null = null;
  for (const p of points) if (p[2] !== null && p[2] !== undefined) { const d = String(p[1] || p[0]); if (!last || d > last) last = d; }
  return last;
}

/** Maximum matching of sides to distinct series (sides are few: simple augmenting paths). */
function matching(adj: number[][]): number {
  const owner = new Map<number, number>();
  const tryAt = (i: number, seen: Set<number>): boolean => {
    for (const j of adj[i]) {
      if (seen.has(j)) continue;
      seen.add(j);
      const o = owner.get(j);
      if (o === undefined || tryAt(o, seen)) { owner.set(j, i); return true; }
    }
    return false;
  };
  let n = 0;
  for (let i = 0; i < adj.length; i++) if (tryAt(i, new Set())) n++;
  return n;
}

export function verifyView(view: ViewResult, cube: CubeInfo, intent: Intent, q: string, fresh: Freshness): VerifyIssue[] {
  const out: VerifyIssue[] = [];
  const timeAsk = TIME_ASK.test(q);
  // U2D #2: with a time unit named, "spend" means time, never dollars.
  // "cost of living" names the CPI, not a dollar cost: the idiom is read as the measure before the dollar check.
  const lq0 = withoutPriceIdiom(q.toLowerCase());
  const lq = timeAsk ? lq0.replace(SPEND_VERB, " ") : lq0;
  const series = view.series.filter((s) => !s.hidden);
  const rawStat = `${intent.requested_statistic ?? ""}`.toLowerCase();
  const stat = timeAsk ? rawStat.replace(SPEND_VERB, " ").replace(/\b(dollars?|expenditures?|cost)\b/g, " ") : rawStat;
  const fams = new Set(series.map((s) => s.unit_family));
  const said = `${view.title} ${series.map((s) => `${s.name} ${s.unit}`).join(" ")}`;
  const level = intent.transform === "level" || !intent.transform;

  // 1. Unit and statistic (only on level views: a growth or index transform changes the unit on purpose). A hard fail
  // needs the user's own words; the model's inferred statistic alone only gives a soft warning.
  if (level) {
    const countAsk = COUNT_ASK.test(lq) || /\bcount\b/.test(stat);
    // A living-cost phrase with "$", "dollars" or "CAD" is the same check intent and askedFamily use.
    const dollars = (s: string) => (DOLLAR_ASK.test(s) || livingCostInDollars(s)) && !NOT_DOLLARS.test(s);
    const rate = (s: string) => RATE_ASK.test(s);
    // A time-spent or duration ask needs a time unit. Counts, persons and dollars are a different measure; a share of
    // time is accepted only when the user asked for a share.
    if (timeAsk && timeSpentAsk(q) && fams.size && !series.some(timeUnit) && !(RATE_ASK.test(lq) && [...fams].every((f) => f === "percent" || f === "rate")))
      out.push({ check: "unit", hard: true, text: `time spent asked, chart shows ${[...fams].join("/")}` });
    else if ((dollars(lq) || dollars(stat)) && !countAsk && fams.size && !fams.has("currency") && !/\$|dollar|cents?\b/i.test(said))
      out.push({ check: "unit", hard: dollars(lq), text: `dollars asked, chart shows ${[...fams].join("/")}` });
    else if ((rate(lq) || rate(stat)) && !countAsk && fams.size && [...fams].every((f) => f === "count" || f === "currency") && !RATE_SAID.test(said))
      out.push({ check: "unit", hard: rate(lq), text: `rate asked, chart shows ${[...fams].join("/")}` });
    else if (countAsk && !RATE_ASK.test(lq) && fams.size && [...fams].every((f) => f === "percent" || f === "rate"))
      out.push({ check: "unit", hard: false, text: `count asked, chart shows ${[...fams].join("/")}` });
  } else if (intent.transform !== "share_of_x") {
    // A change over a window needs two distinct published periods; one period is a 0% change of a value with itself.
    const period = view.period ?? { from: null, to: null };
    if (view.spec?.transform === "pct_change_window" && (!period.from || period.from === period.to))
      out.push({ check: "transform", hard: true, text: `change over a window has one published period (${period.from ?? "none"})` });
    // U2D #3: a growth/index transform over a series that is already a change is a change of a change.
    const twice = series.filter((s) => CHANGE.test(s.name) || CHANGE.test(s.unit ?? "") || s.coordinate.some((c) => CHANGE.test(c.label)));
    if (twice.length) out.push({ check: "transform", hard: true, text: `growth of a growth series: ${twice[0].name}` });
  }

  // 2. Geography: with no place named, a chart limited to one region (no Canada series) answers a narrower question.
  // A comparison whose sides sit on the geography dimension ("US vs overseas") is exempt.
  const askPlaces = intent.places.filter((p) => p.toLowerCase() !== "canada");
  const geoDims = new Set(cube.dimensions.filter(isGeo).map((d) => d.id));
  const sides = intent.compare && intent.compare.length >= 2 && intent.places.length < 2 ? intent.compare : null;
  if (!askPlaces.length && intent.geo_scope !== "by_province" && intent.geo_scope !== "by_cma" && geoDims.size) {
    const geoLabels = new Set(series.flatMap((s) => s.coordinate.filter((c) => geoDims.has(c.dimension_id)).map((c) => c.label).filter(Boolean)));
    const geoCompare = Boolean(sides) && geoLabels.size >= 2;
    if (!geoCompare && geoLabels.size && ![...geoLabels].some((l) => /^canada\b/i.test(l)))
      out.push({ check: "geography", hard: true, text: `no place named, chart shows only ${[...geoLabels].slice(0, 2).join(", ")}` });
  }

  // 3. Comparison coverage: each compared side matches its own plotted series, with current data.
  if (sides) {
    const pids = new Set(series.map((s) => s.pid));
    const multi = pids.size > 1 || new Set(series.map((s) => s.layer)).size > 1;
    // Across tables a series name can be only its place ("Canada"): its own table title then says what it is.
    const srcTitle = new Map((view.sources ?? []).map((s) => [s.pid, s.title]));
    const text = series.map((s) => new Set(tokens(`${s.name} ${s.coordinate.map((c) => c.label).join(" ")}${multi ? ` ${srcTitle.get(s.pid) ?? ""}` : ""}`)));
    // Words every series says (or the table title says, on one table) cannot tell the sides apart. The table title, not
    // the view title: a view title can list the plotted members ("Food, Shelter"), which are exactly the side words.
    const common = new Set([...(text[0] ?? [])].filter((t) => text.every((x) => x.has(t))));
    if (!multi) for (const t of tokens(cube.title)) common.add(t);
    const dist = distinctSides(sides, series.length > 1 ? common : new Set());
    const adj = dist.map((st) => text.map((x, j) => ([...st].some((t) => x.has(t)) ? j : -1)).filter((j) => j >= 0));
    const checkable = dist.map((st, i) => (st.size > 0 ? i : -1)).filter((i) => i >= 0);
    const zero = checkable.filter((i) => !adj[i].length);
    const missing: string[] = [];
    const stale: string[] = [];
    for (const i of checkable) {
      if (!adj[i].length) continue;
      const lasts = adj[i].map((j) => lastOf(series[j].points as (string | number | null)[][])).filter((x): x is string => Boolean(x));
      if (!lasts.length) missing.push(sides[i]);
      else if (lasts.every((l) => l < fresh.hard)) stale.push(sides[i]);
    }
    const live = series.filter((s) => lastOf(s.points as (string | number | null)[][]) !== null);
    if (missing.length) out.push({ check: "comparison", hard: true, text: `compared side has no data: ${missing.join(", ")}` });
    else if (live.length < sides.length) out.push({ check: "comparison", hard: true, text: `${live.length} of ${sides.length} compared sides plotted` });
    // Each requested side must match its own plotted series. Two live series that match no side ("Food vs Shelter"
    // answered with two unrelated series) fail too: series.length >= 2 alone proves nothing.
    else if (zero.length)
      out.push({ check: "comparison", hard: true, text: `compared side not plotted: ${zero.map((i) => sides[i]).join(", ")}` });
    else if (checkable.length >= 2 && matching(adj) < checkable.length)
      out.push({ check: "comparison", hard: true, text: "compared sides share one series" });
    if (stale.length) out.push({ check: "comparison", hard: false, text: `compared side out of date: ${stale.join(", ")}` });
  }

  // 4. Freshness: data that ends before the floor (the engine looks for a current candidate before showing it).
  const last = series.map((s) => lastOf(s.points as (string | number | null)[][])).filter((x): x is string => Boolean(x)).sort().pop();
  if (last && last < fresh.floor) out.push({ check: "freshness", hard: false, text: `data ends ${last.slice(0, 7)}` });
  return out;
}

export const hardOf = (xs: VerifyIssue[]) => xs.filter((x) => x.hard);

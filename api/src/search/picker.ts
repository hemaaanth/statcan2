/**
 * Step 2: table picker. The model sees exactly the SHOW_N reranked candidates (by short id c0..c14) and picks a primary
 * table, an optional secondary (for comparisons that need two tables), and 3-5 alternatives with short angle labels.
 * Strict guard: only ids that were shown are accepted; anything else is dropped and recorded, and rerank order fills in.
 */
import type { TableDoc } from "./backend.ts";
import type { Intent } from "./intent.ts";
import { chatJson, hasOpenAi, MODELS, type LlmUsage } from "./openai.ts";
import { docHasPlace, freshness, tokensOf } from "./hybrid.ts";
import { fold, tokens } from "./text.ts";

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
    return ts.length > 0 && !ts.some((t) => have.has(t));
  });
}

export function describe(d: TableDoc, q: string, places: string[], words: string[] = []): string {
  const fresh = freshness(d);
  const status = d.archived !== "2" ? "archived (no longer updated)" : d.family === "census_2021" ? "2021 Census snapshot"
    : fresh >= 0.6 ? "current" : "active but stale";
  const levels = d.place_levels.length ? d.place_levels.join("/") : "?";
  const geo = places.length ? `; places found: ${places.filter((p) => docHasPlace(d, p)).join(", ") || "none"}`
    : d.place_levels.length && !d.place_levels.includes("country") ? "; no Canada total" : "";
  const survey = d.surveys.length ? ` | survey: ${d.surveys.slice(0, 2).join("; ").slice(0, 90)}` : "";
  const mem = topMembers(d, q, 5);
  const miss = missingWords(d, words);
  return `${d.search_title || d.title} | ${d.frequency || "?"} ${d.period_min.slice(0, 4)}-${d.period_max.slice(0, 7)} (${status})${survey}` +
    ` | units: ${d.unit_families.join(", ") || "?"} | geography: ${levels}${geo}` +
    `${mem.length ? ` | matching members: ${mem.join("; ")}` : ""}${miss.length ? ` | lacks: ${miss.join(", ")}` : ""}`;
}

const PICK_SCHEMA = {
  type: "object", additionalProperties: false, required: ["primary", "secondary", "alternatives", "reason"],
  properties: {
    primary: { type: "string" },
    secondary: { type: ["string", "null"] },
    alternatives: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["id", "angle"], properties: { id: { type: "string" }, angle: { type: "string" } } },
    },
    reason: { type: "string" },
  },
} as const;

const PICK_SYSTEM = `You choose the Statistics Canada table that best answers a search query. You get the query, a short reading of it,
and candidates c0, c1, ... Use ONLY listed ids. Return JSON.
primary: the best table id, or "none" if no candidate publishes the query's main measure.
- It must publish the measure asked: prices for price questions (average prices, not a price index, when an average price is asked),
  dollars for pay or income, counts for "how many", rates for "rate". "lacks: X" means the table has no category or place X: avoid it
  when X is the product, category or place asked.
- Scope: prefer the economy-wide, all-population table from the primary official survey or account over a narrow program,
  sector, sub-population or administrative subset (a benefit program, court cases, one industry's account, one worker type),
  even when the narrow table is newer, unless the query asks for that subset.
- Prefer current tables over archived or stale ones; tables with every named place; a Canada total when no place is named;
  the seasonally adjusted headline series; monthly or quarterly over annual unless annual detail is asked (a year range
  is not a request for annual data). Avoid tables split by a breakdown the query never mentions when a table without it exists.
- Prefer a regularly updated estimates table over a census snapshot, unless the topic exists only in the census or the census is asked.
- Growth or change questions: the table with the plain level series (the chart computes change), not "contributions to" tables.
secondary: only when a comparison needs a second table because no single table has both sides; else null.
alternatives: up to 3 other useful ids with a 2-4 word angle label. reason: at most 10 words.`;

export const PICK_MAX_TOKENS = 150;
/** Measure and statistic words: whether a table "lacks" them is the measure rule's job, not a missing category. */
const PICK_GENERIC = new Set(tokens(`total all level value amount average mean median rate rates percent share estimate estimates annual monthly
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

export async function pickTable(q: string, intent: Intent, shown: string[], docs: Map<string, TableDoc>, signal?: AbortSignal):
  Promise<{ pick: Pick; usage?: LlmUsage; error?: string; slate?: string[] }> {
  if (!hasOpenAi() || shown.length <= 1) return { pick: rerankPick(shown) };
  const placeL = new Set(intent.places.map((p) => fold(p)));
  const words = [...new Set([...intent.member_hints, ...(intent.places.length < 2 ? intent.compare ?? [] : [])])]
    .filter((h) => !placeL.has(fold(h))).slice(0, 6);
  const lines = shown.map((pid, i) => `c${i}: ${describe(docs.get(pid)!, `${intent.topic} ${intent.member_hints.join(" ")} ${q}`, intent.places, words)}`);
  const reading = [
    `topic: ${intent.topic}`, intent.requested_statistic && `statistic asked: ${intent.requested_statistic}`,
    intent.places.length && `places: ${intent.places.join(", ")}`, intent.geo_scope !== "national" && `geography: ${intent.geo_scope}`,
    intent.compare && `compare: ${intent.compare.join(" | ")}`, intent.is_broad && "broad topic: pick the headline table",
  ].filter(Boolean).join("\n");
  try {
    const { value, usage } = await chatJson<RawPick>({
      model: MODELS.picker, system: PICK_SYSTEM, user: `Query: ${q}\n${reading}\n\nCandidates:\n${lines.join("\n")}`,
      schemaName: "pick", schema: PICK_SCHEMA, timeoutMs: Number(process.env.STATCAN_PICKER_TIMEOUT_MS) || 5000, signal, maxTokens: PICK_MAX_TOKENS,
      label: "pick",
    });
    const pick = guardPick(value, shown);
    if (!pick.primary && !pick.none) {
      // Invalid primary id: fall back to rerank order, keep the drop record.
      return { pick: { ...rerankPick(shown), dropped: pick.dropped, source: "rerank" }, usage, slate: lines };
    }
    return { pick, usage, slate: lines };
  } catch (e) {
    if (signal?.aborted) throw e;
    return { pick: rerankPick(shown), error: (e as Error).message, usage: (e as { usage?: LlmUsage }).usage, slate: lines };
  }
}

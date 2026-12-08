/**
 * Step 2: table picker. The model sees exactly the SHOW_N reranked candidates (by short id c0..c14) and picks a primary
 * table, an optional secondary (for comparisons that need two tables), and 3-5 alternatives with short angle labels.
 * Strict guard: only ids that were shown are accepted; anything else is dropped and recorded, and rerank order fills in.
 */
import type { TableDoc } from "./backend.ts";
import type { Intent } from "./intent.ts";
import { chatJson, hasOpenAi, MODELS, type LlmUsage } from "./openai.ts";
import { docHasPlace, freshness } from "./hybrid.ts";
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
  const qt = new Set(tokens(q));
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

export function describe(d: TableDoc, q: string, places: string[]): string {
  const fresh = freshness(d);
  const status = d.archived !== "2" ? "archived (no longer updated)" : d.family === "census_2021" ? "2021 Census snapshot"
    : fresh >= 0.6 ? "current" : "active but stale";
  const geo = places.length ? `; places found: ${places.filter((p) => docHasPlace(d, p)).join(", ") || "none"}`
    : d.place_levels.length && !d.place_levels.includes("country") ? `; no Canada total (${d.place_levels.join("/")} only)` : "";
  const dims = [...new Set(d.search_dimensions.split(" | ").map((x) => x.trim()).filter(Boolean))].slice(0, 8).join("; ");
  const mem = topMembers(d, q);
  return `${d.search_title || d.title} | ${d.frequency || "?"} ${d.period_min.slice(0, 7)}..${d.period_max.slice(0, 7)} (${status})` +
    ` | units: ${d.unit_families.join(", ") || "?"} | dims: ${dims}${geo}${mem.length ? ` | matching members: ${mem.join("; ")}` : ""}`;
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

const PICK_SYSTEM = `You choose which Statistics Canada table best answers a search query. You get the query, a short reading of it,
and a numbered candidate list (ids c0, c1, ...). Use ONLY ids from the list. Return JSON.

primary: the id of the single best table, or "none" if every candidate is unrelated to the query's main measure.
Rules for primary:
- It must publish the measure asked for: prices for price questions (average retail prices, not a price index, when "average price" is asked),
  wages or earnings in dollars for pay questions (not counts of people), counts for "how many", rates for "rate".
- Prefer a current table (data in the last two years) over an archived or stale one; use a stale one only if no current table has the measure.
- Prefer a table that has every named place (see "places found") and every compared category in one table.
- No place named: prefer a table with a Canada total; avoid tables marked "no Canada total" unless the query asks by province or city.
- Prefer the headline table for broad topics (the main national series, not a narrow sub-topic or a technical supplement).
- Prefer monthly or quarterly over annual when both fit, unless the query asks for annual or census-type detail.
- Prefer the seasonally adjusted headline table (for example "Labour force characteristics, monthly, seasonally adjusted") over
  unadjusted, supplementary, student, special-population or program tables, unless the query asks for that group.
- For current levels (population, counts, income) prefer a regularly updated estimates table over a "2021 Census snapshot".
  Use a census table only when the topic exists only in the census (language, ethnicity, commuting, dwelling type) or the query asks for census.
- Growth, change or percent questions: pick the table with the plain level series (the chart computes the growth).
  Avoid "contributions to", "components of" or decomposition tables unless the query asks about components.
secondary: only when a comparison needs a second table because no single table has both sides; else null.
alternatives: 3 to 5 other useful ids, each with a 2-5 word angle label saying what view it gives (e.g. "by province", "rent prices",
  "building permits value"). Do not repeat the primary. Skip unrelated or archived tables when current ones exist.
reason: at most 15 words.`;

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
  Promise<{ pick: Pick; usage?: LlmUsage; error?: string }> {
  if (!hasOpenAi() || shown.length <= 1) return { pick: rerankPick(shown) };
  const lines = shown.map((pid, i) => `c${i}: ${describe(docs.get(pid)!, `${intent.topic} ${intent.member_hints.join(" ")} ${q}`, intent.places)}`);
  const reading = [
    `topic: ${intent.topic}`, intent.requested_statistic && `statistic asked: ${intent.requested_statistic}`,
    intent.places.length && `places: ${intent.places.join(", ")}`, intent.geo_scope !== "national" && `geography: ${intent.geo_scope}`,
    intent.compare && `compare: ${intent.compare.join(" | ")}`, intent.time && `time: ${JSON.stringify(intent.time)}`,
    intent.is_broad && "broad topic: pick the headline table",
  ].filter(Boolean).join("\n");
  try {
    const { value, usage } = await chatJson<RawPick>({
      model: MODELS.picker, system: PICK_SYSTEM, user: `Query: ${q}\n${reading}\n\nCandidates:\n${lines.join("\n")}`,
      schemaName: "pick", schema: PICK_SCHEMA, timeoutMs: Number(process.env.STATCAN_PICKER_TIMEOUT_MS) || 6000, signal, maxTokens: 300,
    });
    const pick = guardPick(value, shown);
    if (!pick.primary && !pick.none) {
      // Invalid primary id: fall back to rerank order, keep the drop record.
      return { pick: { ...rerankPick(shown), dropped: pick.dropped, source: "rerank" }, usage };
    }
    return { pick, usage };
  } catch (e) {
    if (signal?.aborted) throw e;
    return { pick: rerankPick(shown), error: (e as Error).message, usage: (e as { usage?: LlmUsage }).usage };
  }
}

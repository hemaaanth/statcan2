/**
 * U2B bake-off: offline enrichment joined onto the live catalog (STATCAN_ENRICH=<enriched_tables.jsonl>).
 * Adds LLM aliases (BM25 field + coverage tokens), a scope tier (authority prior) and a card text (shown to rerankers).
 * Also the tier prior: narrow-scope tables lose to headline tables unless the query names the scope.
 */
import { readTextMaybeGz } from "./gz.ts";
import type { TableDoc } from "./backend.ts";
import { fold } from "./text.ts";

/** One enriched_tables.jsonl row after cleanCard: every field has its declared type or is absent. */
export interface Card {
  pid: string; title?: string; survey?: string; tier?: string; card_text?: string; period_max?: string; frequency?: string;
  cansim_id?: string; table_number?: string; archived?: boolean;
  aliases?: string[]; not_for?: string[]; unit_families?: string[]; geo_levels?: string[];
  dimensions?: { name: string; role: string }[]; top_members?: { dim: string; labels: string[] }[];
}

const STRING_FIELDS = ["title", "survey", "tier", "card_text", "period_max", "frequency", "cansim_id", "table_number"] as const;
export const CARD_LIST_FIELDS = ["aliases", "not_for", "unit_families", "geo_levels"] as const;
const strings = (x: unknown): string[] => (Array.isArray(x) ? x.filter((v): v is string => typeof v === "string") : []);
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/**
 * A card row with every field coerced to its type, or undefined without a string pid. A wrong-typed field (a string
 * `aliases`, a number `tier`, a null list item) becomes empty or absent, so no caller can throw on `.join` or `.map`.
 */
export function cleanCard(raw: unknown): Card | undefined {
  if (!isObj(raw) || typeof raw.pid !== "string" || !raw.pid) return undefined;
  const c: Card = { pid: raw.pid };
  for (const k of STRING_FIELDS) if (typeof raw[k] === "string") c[k] = raw[k] as string;
  if (raw.archived === true) c.archived = true;
  for (const k of CARD_LIST_FIELDS) c[k] = strings(raw[k]);
  c.dimensions = (Array.isArray(raw.dimensions) ? raw.dimensions : []).filter(isObj)
    .filter((d) => typeof d.name === "string" && typeof d.role === "string").map((d) => ({ name: d.name as string, role: d.role as string }));
  c.top_members = (Array.isArray(raw.top_members) ? raw.top_members : []).filter(isObj)
    .filter((m) => typeof m.dim === "string").map((m) => ({ dim: m.dim as string, labels: strings(m.labels) }));
  return c;
}

/** U2D: labels of the measure-role dimensions (from the enriched metadata, so new tables get them with no curation). */
function measuresOf(c: Card): string[] {
  const roles = new Set((c.dimensions ?? []).filter((d) => d.role === "measure").map((d) => d.name));
  return (c.top_members ?? []).filter((m) => roles.has(m.dim)).flatMap((m) => m.labels).slice(0, 8);
}

let cache: { path: string; map: Map<string, Card> } | undefined;

export function enrichPath(): string | undefined { return process.env.STATCAN_ENRICH || undefined; }

/** Cards by pid. A bad file gives an empty map (raw catalog titles) and a bad line is skipped: both are logged, never thrown. */
export function loadCards(path: string, log: (m: string) => void = console.warn): Map<string, Card> {
  const map = new Map<string, Card>();
  let text: string;
  try { text = readTextMaybeGz(path); } catch (e) {
    log(`warning: search cards at ${path} not readable (${(e as NodeJS.ErrnoException).code ?? (e as Error).name}); using raw catalog titles`);
    return map;
  }
  let bad = 0;
  for (const l of text.split("\n")) {
    if (!l.trim()) continue;
    try {
      const c = cleanCard(JSON.parse(l));
      if (c) map.set(c.pid, c); else bad++;
    } catch { bad++; }
  }
  if (bad) log(`warning: search cards at ${path}: ${bad} malformed line(s) skipped, ${map.size} kept`);
  return map;
}

export function enrichDocs(docs: TableDoc[]): TableDoc[] {
  const path = enrichPath();
  if (!path) return docs;
  if (cache?.path !== path) cache = { path, map: loadCards(path) };
  return docs.map((d) => {
    const c = cache!.map.get(d.pid);
    if (!c) return d;
    return { ...d, search_aliases: (c.aliases ?? []).join(" | "), tier: c.tier, card_text: c.card_text, not_for: c.not_for ?? [],
      measures: measuresOf(c) };
  });
}

/** Tier authority multiplier (score points added in rerank). Unlocked to 0 when the query names the scope. */
const TIER_PENALTY: Record<string, number> = {
  headline_national: 0, headline_provincial: 0, headline_cma: 0, census_snapshot: 0,
  specialized_survey: -0.8, job_vacancies: -0.6, sector_economic_account: -0.9, specialized_program_ei: -0.9,
  criminal_court_cases: -1.0, historical_archived: -0.5,
};
const UNLOCK: Record<string, RegExp> = {
  criminal_court_cases: /\b(courts?|cases?|charges?|convict\w*|sentenc\w*|trials?|prosecut\w*|accused|youth justice)\b/,
  specialized_program_ei: /\b(employment insurance|ei|benefits?|claimants?|beneficiar\w*|jobless claims?)\b/,
  job_vacancies: /\b(vacanc\w*|job openings?|unfilled|openings?|hiring)\b/,
  sector_economic_account: /\b(accounts?|satellite|tourism|culture|sport|cannabis|natural resources? sector|environmental|physical flow|household sector)\b/,
  specialized_survey: /\b(business conditions?|business expectations?|obstacles?|business outlook|businesses? (expect|plan)\w*|cbcs)\b/,
  historical_archived: /\b(18\d\d|19\d\d|historical|history|discontinued|archived?|old|since 19\d\d)\b/,
};

export function tierPenalty(d: TableDoc, q: string): number {
  if (!d.tier || process.env.STATCAN_TIER_PRIOR === "0") return 0;
  const p = TIER_PENALTY[d.tier] ?? 0;
  if (!p) return 0;
  const rx = UNLOCK[d.tier];
  if (rx && rx.test(fold(q))) return 0;
  return p * (Number(process.env.STATCAN_TIER_SCALE) || 1);
}

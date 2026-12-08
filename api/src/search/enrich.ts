/**
 * U2B bake-off: offline enrichment joined onto the live catalog (STATCAN_ENRICH=<enriched_tables.jsonl>).
 * Adds LLM aliases (BM25 field + coverage tokens), a scope tier (authority prior) and a card text (shown to rerankers).
 * Also the tier prior: narrow-scope tables lose to headline tables unless the query names the scope.
 */
import { readFileSync } from "node:fs";
import type { TableDoc } from "./backend.ts";
import { fold } from "./text.ts";

interface Card {
  pid: string; aliases?: string[]; not_for?: string[]; tier?: string; card_text?: string;
  dimensions?: { name: string; role: string }[]; top_members?: { dim: string; labels: string[] }[];
}

/** U2D: labels of the measure-role dimensions (from the enriched metadata, so new tables get them with no curation). */
function measuresOf(c: Card): string[] {
  const roles = new Set((c.dimensions ?? []).filter((d) => d.role === "measure").map((d) => d.name));
  return (c.top_members ?? []).filter((m) => roles.has(m.dim)).flatMap((m) => m.labels).slice(0, 8);
}

let cache: { path: string; map: Map<string, Card> } | undefined;

export function enrichPath(): string | undefined { return process.env.STATCAN_ENRICH || undefined; }

export function enrichDocs(docs: TableDoc[]): TableDoc[] {
  const path = enrichPath();
  if (!path) return docs;
  if (cache?.path !== path) {
    const map = new Map<string, Card>();
    for (const l of readFileSync(path, "utf8").split("\n")) if (l.trim()) { const c = JSON.parse(l) as Card; map.set(c.pid, c); }
    cache = { path, map };
  }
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

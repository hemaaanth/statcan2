/**
 * Field-weighted BM25 over every queryable table.
 * Fields: title (search_title), meta (subjects, surveys, dimension names, CANSIM id, table number), members (search_members),
 * notes (search_notes). Porter-stemmed. OR semantics with a coverage boost, so one extra word never empties the result.
 * A table prior favours active and fresh tables; an optional geography prior favours tables with the asked place level.
 */
import type { TableDoc } from "./backend.ts";
import { tokens } from "./text.ts";

export const FIELDS = { title: 3.0, aliases: Number(process.env.STATCAN_ALIAS_WEIGHT) || 2.0, meta: 1.2, members: 1.0, notes: 0.15 } as const;
type Field = keyof typeof FIELDS;
const FIELD_NAMES = Object.keys(FIELDS) as Field[];
const K1 = 1.2;
const B = 0.75;

interface Postings { ix: Int32Array; tf: Float32Array }

export const tableNumberOf = (pid: string) => `${pid.slice(0, 2)}-${pid.slice(2, 4)}-${pid.slice(4, 8)}-01`;

export function fieldText(d: TableDoc): Record<Field, string> {
  return {
    title: d.search_title || d.title,
    aliases: (d.search_aliases ?? "").replaceAll(" | ", " "),
    meta: [d.subjects.join(" "), d.surveys.join(" "), d.search_dimensions.replaceAll(" | ", " "), d.cansim_id ?? "", tableNumberOf(d.pid)].join(" "),
    members: d.search_members.replaceAll(" | ", " "),
    notes: d.search_notes.replaceAll(" | ", " "),
  };
}

/** Active: still published (archived = "2") and data within 3 years of today, or a 2021 Census table. */
export function tablePrior(d: TableDoc, year: number): { prior: number; active: boolean } {
  const y = Number(d.period_max.slice(0, 4)) || 0;
  const active = d.archived === "2" && (y >= year - 3 || d.family === "census_2021");
  return { active, prior: active ? 1 : d.archived === "2" ? 0.55 : 0.35 };
}

export class Bm25 {
  readonly docs: TableDoc[];
  readonly pos: Map<string, number>;
  readonly prior: Float32Array;
  readonly active: Uint8Array;
  private readonly post: Record<Field, Map<string, Postings>>;
  private readonly dl: Record<Field, Float32Array>;
  private readonly avgdl: Record<Field, number>;
  private readonly df: Map<string, number>;

  constructor(docs: TableDoc[], year = new Date().getUTCFullYear()) {
    this.docs = docs;
    this.pos = new Map(docs.map((d, i) => [d.pid, i]));
    const n = docs.length;
    const tmp = {} as Record<Field, Map<string, { ix: number[]; tf: number[] }>>;
    this.dl = {} as Record<Field, Float32Array>;
    for (const f of FIELD_NAMES) { tmp[f] = new Map(); this.dl[f] = new Float32Array(n); }
    const seen = new Map<string, number>(); // term -> last doc index counted for df
    this.df = new Map();
    docs.forEach((d, i) => {
      const text = fieldText(d);
      for (const f of FIELD_NAMES) {
        const toks = tokens(text[f]);
        this.dl[f][i] = toks.length;
        const counts = new Map<string, number>();
        for (const t of toks) counts.set(t, (counts.get(t) ?? 0) + 1);
        const p = tmp[f];
        for (const [t, c] of counts) {
          let e = p.get(t);
          if (!e) { e = { ix: [], tf: [] }; p.set(t, e); }
          e.ix.push(i); e.tf.push(c);
          if (seen.get(t) !== i) { seen.set(t, i); this.df.set(t, (this.df.get(t) ?? 0) + 1); }
        }
      }
    });
    this.post = {} as Record<Field, Map<string, Postings>>;
    this.avgdl = {} as Record<Field, number>;
    for (const f of FIELD_NAMES) {
      const m = new Map<string, Postings>();
      for (const [t, e] of tmp[f]) m.set(t, { ix: Int32Array.from(e.ix), tf: Float32Array.from(e.tf) });
      this.post[f] = m;
      let s = 0;
      for (const x of this.dl[f]) s += x;
      this.avgdl[f] = s / Math.max(1, n) || 1;
    }
    this.prior = new Float32Array(n);
    this.active = new Uint8Array(n);
    docs.forEach((d, i) => { const p = tablePrior(d, year); this.prior[i] = p.prior; this.active[i] = p.active ? 1 : 0; });
  }

  /** Top-k tables for a query. Scores are BM25 x coverage boost x priors. */
  search(q: string, opts: { k?: number; geoLevels?: string[]; prior?: boolean; only?: (d: TableDoc) => boolean } = {}): { pid: string; score: number }[] {
    const k = opts.k ?? 100;
    const qt = [...new Set(tokens(q))];
    if (!qt.length) return [];
    const n = this.docs.length;
    const score = new Float32Array(n);
    const hits = new Uint8Array(n);
    qt.forEach((t) => {
      const df = this.df.get(t) ?? 0;
      if (!df) return;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      const hitThis = new Uint8Array(n);
      for (const f of FIELD_NAMES) {
        const p = this.post[f].get(t);
        if (!p) continue;
        const w = FIELDS[f] * idf;
        const dl = this.dl[f];
        const avg = this.avgdl[f];
        for (let j = 0; j < p.ix.length; j++) {
          const i = p.ix[j];
          const tf = p.tf[j];
          score[i] += w * (tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * dl[i]) / avg));
          if (f !== "notes") hitThis[i] = 1;
        }
      }
      for (let i = 0; i < n; i++) hits[i] += hitThis[i];
    });
    const levels = opts.geoLevels?.length ? opts.geoLevels : undefined;
    const usePrior = opts.prior !== false;
    const out: { i: number; s: number }[] = [];
    for (let i = 0; i < n; i++) {
      if (score[i] <= 0) continue;
      if (opts.only && !opts.only(this.docs[i])) continue;
      let s = score[i] * (0.4 + hits[i] / qt.length) ** 1.5;
      if (usePrior) {
        s *= this.prior[i];
        if (levels && !levels.some((l) => this.docs[i].place_levels.includes(l))) s *= 0.6;
      }
      out.push({ i, s });
    }
    out.sort((a, b) => b.s - a.s);
    return out.slice(0, k).map(({ i, s }) => ({ pid: this.docs[i].pid, score: s }));
  }

  /** Document frequency of a stemmed term (for tests and diagnostics). */
  docFreq(term: string): number { return this.df.get(term) ?? 0; }
}

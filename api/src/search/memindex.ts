/**
 * U2B bake-off, Step 1b: in-process non-geography member index (STATCAN_MEMBER_INDEX=<members_nongeo.tsv>).
 * One BM25 document per distinct "label | parent path" (label weight 1, path weight 0.4), with the tables that publish it.
 * A query is expanded with the engine's acronym and synonym tables, scored over distinct labels, then spread to tables:
 * best member per table x table authority (tier) x 0.5 for discontinued members. $0, local, no network.
 */
import { readFileSync } from "node:fs";
import { coordRowOk } from "./artifacts.ts";
import type { TableDoc } from "./backend.ts";
import { acronym, SYN } from "./intent.ts";
import { tokens, words } from "./text.ts";

/** Everyday words for official member labels (generic, not per query). */
const EXPAND: Record<string, string> = {
  car: "motor vehicle", cars: "motor vehicle", auto: "motor vehicle", vehicle: "motor vehicle", stolen: "theft",
  dairy: "milk", petrol: "gasoline", gas: "gasoline", cancer: "malignant neoplasms", suicide: "intentional self-harm",
  pay: "wages", salary: "wages", salaries: "wages", earn: "earnings wages", make: "wages earnings", jobs: "employment", job: "employment",
  jobless: "unemployment", rent: "rent", ev: "battery electric plug-in hybrid", evs: "battery electric plug-in hybrid",
  electric: "battery electric", hybrid: "plug-in hybrid electric", groceries: "food purchased from stores", food: "food",
};

export const TIER_PRIOR: Record<string, number> = { headline_national: 1.0, headline_provincial: 0.95, headline_cma: 0.9, census_snapshot: 0.75,
  specialized_survey: 0.7, job_vacancies: 0.7, sector_economic_account: 0.6, specialized_program_ei: 0.6, criminal_court_cases: 0.55,
  historical_archived: 0.35 };

const K1 = 1.2, B = 0.75, PATH_W = 0.4;

export interface MemberHit { pid: string; score: number; label: string; path: string }

/** One matched member coordinate of a candidate table (carried into the picker and the spec builder). */
export interface Coord {
  pid: string; dimId: number; dimName: string; memberId: number; label: string; path: string;
  terminated: boolean; total: boolean; depth: number; score: number; phrase: string;
}

export class MemberIndex {
  readonly texts: { label: string; path: string }[] = [];
  /** distinct text -> coordinate indices */
  private readonly rows: Int32Array[] = [];
  private readonly pids: string[] = [];
  private readonly pidIx = new Map<string, number>();
  /** Coordinate columns (one entry per TSV row). */
  private readonly cPid: Int32Array;
  private readonly cDim: Int32Array;
  private readonly cMem: Int32Array;
  private readonly cFlags: Uint8Array; // bit0 terminated, bit1 total, bits2.. depth
  private readonly cDimName: Int32Array;
  private readonly dimNames: string[] = [];
  private readonly post = new Map<string, { ix: Int32Array; w: Float32Array }>();
  private readonly len: Float32Array;
  private readonly avg: number;
  private readonly prior: Float32Array;
  readonly loadMs: number;

  constructor(path: string, docs: TableDoc[]) {
    const t0 = performance.now();
    const pidIx = this.pidIx;
    const textIx = new Map<string, number>();
    const dnIx = new Map<string, number>();
    const rowsTmp: number[][] = [];
    const raw = readFileSync(path, "utf8");
    let nl = 0;
    for (let i = raw.indexOf("\n"); i >= 0; i = raw.indexOf("\n", i + 1)) nl++;
    const cap = nl + 1;
    const cPid = new Int32Array(cap), cDim = new Int32Array(cap), cMem = new Int32Array(cap), cFlags = new Uint8Array(cap), cDn = new Int32Array(cap);
    let nc = 0;
    let s = 0;
    while (s < raw.length) {
      let e = raw.indexOf("\n", s);
      if (e < 0) e = raw.length;
      const line = raw.slice(s, e);
      s = e + 1;
      if (!line) continue;
      const f = line.split("\t");
      if (!coordRowOk(f)) continue; // malformed row: skipped, never a half-filled coordinate
      const [pid, dimId, memId, label, ppath, dimName, term, depth, total] = f;
      let pi = pidIx.get(pid);
      if (pi === undefined) { pi = this.pids.length; this.pids.push(pid); pidIx.set(pid, pi); }
      const key = `${label}\t${ppath}`;
      let ti = textIx.get(key);
      if (ti === undefined) { ti = this.texts.length; this.texts.push({ label, path: ppath }); textIx.set(key, ti); rowsTmp.push([]); }
      let di = dnIx.get(dimName);
      if (di === undefined) { di = this.dimNames.length; this.dimNames.push(dimName); dnIx.set(dimName, di); }
      cPid[nc] = pi; cDim[nc] = Number(dimId); cMem[nc] = Number(memId); cDn[nc] = di;
      cFlags[nc] = (term === "1" ? 1 : 0) | (total === "1" ? 2 : 0) | (Math.min(63, Number(depth) || 0) << 2);
      rowsTmp[ti].push(nc);
      nc++;
    }
    for (const r of rowsTmp) this.rows.push(Int32Array.from(r));
    this.cPid = cPid.subarray(0, nc); this.cDim = cDim.subarray(0, nc); this.cMem = cMem.subarray(0, nc);
    this.cFlags = cFlags.subarray(0, nc); this.cDimName = cDn.subarray(0, nc);
    const n = this.texts.length;
    this.len = new Float32Array(n);
    const tmp = new Map<string, { ix: number[]; w: number[] }>();
    let tot = 0;
    this.texts.forEach((t, i) => {
      const lt = tokens(t.label);
      const pt = tokens(t.path);
      const c = new Map<string, number>();
      for (const x of lt) c.set(x, (c.get(x) ?? 0) + 1);
      for (const x of pt) c.set(x, Math.max(c.get(x) ?? 0, 0) + PATH_W);
      this.len[i] = lt.length + PATH_W * pt.length;
      tot += this.len[i];
      for (const [x, w] of c) { let p = tmp.get(x); if (!p) { p = { ix: [], w: [] }; tmp.set(x, p); } p.ix.push(i); p.w.push(w); }
    });
    this.avg = tot / Math.max(1, n) || 1;
    for (const [x, p] of tmp) this.post.set(x, { ix: Int32Array.from(p.ix), w: Float32Array.from(p.w) });
    const tier = new Map(docs.map((d) => [d.pid, d.tier]));
    this.prior = Float32Array.from(this.pids, (p) => TIER_PRIOR[tier.get(p) ?? ""] ?? 0.7);
    this.loadMs = performance.now() - t0;
  }

  static expand(q: string): string[] {
    const ws = words(q.toLowerCase());
    const extra: string[] = [];
    for (const w of ws) {
      { const x = acronym(w); if (x) extra.push(x); }
      if (EXPAND[w]) extra.push(EXPAND[w]);
      else if (SYN[w] && !/years|females|males/.test(SYN[w])) extra.push(SYN[w]);
    }
    return [...new Set(tokens([q, ...extra].join(" ")))];
  }

  /** BM25 over distinct texts: scored texts (best first) with the query-word bit mask of each. */
  private scoreTexts(qt: string[]): { cand: { i: number; s: number }[]; mask: Uint32Array } {
    const n = this.texts.length;
    const score = new Float32Array(n);
    const hits = new Uint8Array(n);
    const mask = new Uint32Array(n);
    const touched: number[] = [];
    for (const [ti, t] of qt.slice(0, 31).entries()) {
      const p = this.post.get(t);
      if (!p) continue;
      const idf = Math.log(1 + (n - p.ix.length + 0.5) / (p.ix.length + 0.5));
      for (let j = 0; j < p.ix.length; j++) {
        const i = p.ix[j];
        const tf = p.w[j];
        if (score[i] === 0) touched.push(i);
        score[i] += idf * (tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * this.len[i]) / this.avg));
        hits[i]++;
        mask[i] |= 1 << ti;
      }
    }
    const cand: { i: number; s: number }[] = [];
    for (const i of touched) cand.push({ i, s: score[i] * (0.4 + hits[i] / qt.length) ** 1.5 });
    cand.sort((a, b) => b.s - a.s);
    return { cand, mask };
  }

  search(q: string, k = 50): MemberHit[] {
    const qt = MemberIndex.expand(q);
    if (!qt.length) return [];
    const { cand, mask } = this.scoreTexts(qt);
    // Best member per table; the coverage boost uses the union of query words over the table's matched members
    // (a wage table with a "Registered nurses" member covers "nurses make" across two dimensions).
    const best = new Map<number, { s: number; ti: number; u: number }>();
    const boost = (m: number) => (0.4 + popcount(m) / qt.length) ** 1.5;
    for (const { i, s } of cand.slice(0, 2000)) {
      for (const c of this.rows[i]) {
        const pi = this.cPid[c];
        const sc = (s / boost(mask[i])) * this.prior[pi] * (this.cFlags[c] & 1 ? 0.5 : 1);
        const b = best.get(pi);
        if (!b) best.set(pi, { s: sc, ti: i, u: mask[i] });
        else { b.u |= mask[i]; if (sc > b.s) { b.s = sc; b.ti = i; } }
      }
    }
    for (const b of best.values()) b.s *= boost(b.u);
    return [...best].sort((a, b) => b[1].s - a[1].s).slice(0, k)
      .map(([pi, b]) => ({ pid: this.pids[pi], score: b.s, label: this.texts[b.ti].label, path: this.texts[b.ti].path }));
  }

  /**
   * Matched member coordinates for candidate tables. Each phrase (topic, member words, compared sides) is scored on its
   * own; a table keeps its best ~2 coordinates per phrase, taken round-robin over phrases so every compared side gets one.
   * A coordinate must match at least half of a multi-word phrase. Discontinued members count half. $0, local.
   */
  coordsFor(phrases: string[], pids: string[], perTable = 4): Map<string, Coord[]> {
    const want = new Map<number, string>();
    for (const p of pids) { const pi = this.pidIx.get(p); if (pi !== undefined) want.set(pi, p); }
    const out = new Map<string, Coord[]>();
    if (!want.size) return out;
    const per: Map<number, Coord[]>[] = [];
    const seenPhrase = new Set<string>();
    for (const ph of phrases) {
      const key = ph.trim().toLowerCase();
      if (!key || seenPhrase.has(key)) continue;
      seenPhrase.add(key);
      const qt = MemberIndex.expand(ph);
      const own = tokens(ph).length;
      if (!qt.length) continue;
      const { cand, mask } = this.scoreTexts(qt);
      const need = own >= 2 ? Math.ceil(own / 2) : 1;
      const m = new Map<number, Coord[]>();
      for (const { i, s } of cand.slice(0, 4000)) {
        const hit = popcount(mask[i]);
        if (hit < need) continue;
        // Precision: one shared word must be at least half of the member label ("gas" does not make "Oil and gas
        // extraction" a match for "GHG"); two or more shared words always count.
        if (hit < 2 && hit / Math.max(1, tokens(this.texts[i].label).length) < 0.5) continue;
        for (const c of this.rows[i]) {
          const pi = this.cPid[c];
          const pid = want.get(pi);
          if (pid === undefined) continue;
          const f = this.cFlags[c];
          let l = m.get(pi);
          if (!l) { l = []; m.set(pi, l); }
          if (l.length >= 6) continue;
          l.push({ pid, dimId: this.cDim[c], dimName: this.dimNames[this.cDimName[c]], memberId: this.cMem[c], label: this.texts[i].label,
            path: this.texts[i].path, terminated: Boolean(f & 1), total: Boolean(f & 2), depth: f >> 2, score: s * (f & 1 ? 0.5 : 1), phrase: ph });
        }
      }
      for (const l of m.values()) l.sort((a, b) => b.score - a.score || a.depth - b.depth);
      per.push(m);
    }
    for (const [pi, pid] of want) {
      const lists = per.map((m) => (m.get(pi) ?? []).slice(0, 2));
      const got: Coord[] = [];
      for (let r = 0; r < 2 && got.length < perTable; r++) {
        for (const l of lists) {
          const c = l[r];
          if (c && got.length < perTable && !got.some((g) => g.dimId === c.dimId && g.memberId === c.memberId)) got.push(c);
        }
      }
      if (got.length) out.set(pid, got);
    }
    return out;
  }
}

function popcount(x: number): number { let c = 0; while (x) { x &= x - 1; c++; } return c; }

let idx: { path: string; index: MemberIndex | undefined } | undefined;
export function getMemberIndex(docs: TableDoc[]): MemberIndex | undefined {
  const path = process.env.STATCAN_MEMBER_INDEX;
  if (!path) return undefined;
  if (idx?.path !== path) {
    let index: MemberIndex | undefined;
    try { index = new MemberIndex(path, docs); } catch (e) {
      // Directory, unreadable or malformed file: members come from the table metadata instead.
      console.warn(`warning: search coord index at ${path} not loaded (${(e as NodeJS.ErrnoException).code ?? (e as Error).name}); falling back`);
    }
    idx = { path, index };
  }
  return idx.index;
}

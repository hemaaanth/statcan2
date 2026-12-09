/**
 * U2C Part 3: exact TypeScript port of reranker_pkg/card.py v1 (the trained StatCan cross-encoder's input card).
 * One line per (query, table). Metadata only: no PID, table number or CANSIM id ever appears.
 * Field order (separator " | "): Title | Survey | Scope | Units | Geography | Latest | Status | Aliases | Not for | Matches
 * Python semantics kept on purpose: Unicode \b and \s, str.strip whitespace, code-point lengths, NFD + ASCII fold.
 * Parity with card.py is checked by tools/card_parity.ts (character for character).
 */
import { openSync, readSync, fstatSync, closeSync } from "node:fs";
import { isGzip, readMaybeGz, readTextMaybeGz } from "./gz.ts";
import { cleanCard } from "./enrich.ts";
import { coordRowOk } from "./artifacts.ts";

export const SEP = " | ";
const MAX_ALIASES = 4, MAX_NOT_FOR = 3, MAX_COORDS = 4, MAX_TITLE_CHARS = 220, MAX_LABEL_CHARS = 90;

const TIER_TEXT: Record<string, string> = {
  headline_national: "headline national", headline_provincial: "headline provincial", headline_cma: "headline city (CMA)",
  census_snapshot: "census snapshot", historical_archived: "historical archived", criminal_court_cases: "criminal court cases",
  specialized_program_ei: "specialized program (Employment Insurance)", job_vacancies: "job vacancies",
  sector_economic_account: "sector economic account", specialized_survey: "specialized survey",
};
const UNIT_TEXT: Record<string, string> = {
  percent: "percent", count: "count", currency: "dollars", index: "index", rate: "rate", time: "time", mass: "mass (tonnes/kg)",
  volume: "volume", ratio: "ratio", area: "area", length: "length", energy: "energy", other: "other",
};
const GEO_TEXT: Record<string, string> = {
  country: "Canada", province: "provinces", "schema:0001": "provinces", "schema:0503": "cities (CMA)", "schema:0505": "cities (CMA)",
  "schema:0504": "towns (CA)", "schema:0506": "towns (CA)", "schema:0003": "census divisions", "schema:0005": "municipalities",
  "schema:0007": "electoral districts",
};
const GEO_ORDER = ["Canada", "provinces", "cities (CMA)", "towns (CA)", "census divisions", "municipalities", "electoral districts", "local areas"];
const STOP = new Set(`a an and are as at be by for from has have how in is it its of on or per that the this to was were
what when where which who will with do does did many much me show give find get data statistics statistic stats
table tables number canada canadian there their about over between than i my we our you your any all`.split(/\s+/));

// Python's Unicode \w (letters, numbers, underscore) and str.isspace() whitespace, so \b, \s and strip() match card.py.
const W = String.raw`[\p{L}\p{N}_]`;
const PYWS = String.raw`[\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]`;
const B0 = `(?<!${W})`, B1 = `(?!${W})`;
const PID_RX = new RegExp(String.raw`${B0}\p{Nd}{8}(?:\p{Nd}{2})?${B1}`, "gu");
const TABLENO_RX = new RegExp(String.raw`${B0}\p{Nd}{2}-\p{Nd}{2}-\p{Nd}{4}(?:-\p{Nd}{2})?${B1}`, "gu");
const CANSIM_RX = new RegExp(String.raw`${B0}\p{Nd}{3}-\p{Nd}{4}${B1}`, "gu");
const WS2_RX = new RegExp(`${PYWS}{2,}`, "gu");
const LSTRIP_RX = new RegExp(`^${PYWS}+`, "u"), RSTRIP_RX = new RegExp(`${PYWS}+$`, "u");
const pyStrip = (s: string) => s.replace(LSTRIP_RX, "").replace(RSTRIP_RX, "");
const pyRstrip = (s: string) => s.replace(RSTRIP_RX, "");

export const fold = (s: string | null | undefined) => (s ?? "").normalize("NFD").replace(/[^\x00-\x7f]/g, "").toLowerCase();
export const stem = (t: string) => t.length > 4 && t.endsWith("ies") ? `${t.slice(0, -3)}y`
  : t.length > 3 && t.endsWith("s") && !t.endsWith("ss") ? t.slice(0, -1) : t;
export const cardTokens = (s: string | null | undefined): string[] =>
  (fold(s).match(/[a-z0-9]+/g) ?? []).filter((t) => !STOP.has(t) && t.length > 1).map(stem);

export function scrub(s: string | null | undefined): string {
  let x = (s ?? "").replace(TABLENO_RX, "").replace(CANSIM_RX, "").replace(PID_RX, "");
  return pyStrip(x.replace(WS2_RX, " "));
}

/** Python clip: lengths in code points. */
export function clip(s: string, n: number): string {
  const cp = Array.from(s);
  return cp.length <= n ? s : `${pyRstrip(cp.slice(0, n - 1).join(""))}…`;
}

export function latestText(periodMax: string | null | undefined, frequency: string | null | undefined): string {
  const p = Array.from(periodMax ?? "").slice(0, 10).join("");
  if (!p) return "unknown";
  const f = (frequency ?? "").toLowerCase();
  const y = p.slice(0, 4), m = p.slice(5, 7);
  let out: string;
  if (f.includes("month") || f.includes("week") || f.includes("daily")) out = `${y}-${m}`;
  else if (f.includes("quarter")) out = m && /^\p{Nd}+$/u.test(m) ? `${y} Q${Math.floor((Number(m) - 1) / 3) + 1}` : y;
  else out = y;
  return frequency ? `${out} (${frequency})` : out;
}

export function geoText(levels: string[] | null | undefined): string {
  const seen = new Set((levels ?? []).map((g) => GEO_TEXT[g] ?? "local areas"));
  return GEO_ORDER.filter((g) => seen.has(g)).join(", ") || "not stated";
}

export interface CardCoord {
  dim: string; label: string; parent: string; terminated: boolean; depth: number; isTotal: boolean;
  dimId: number; memberId: number; ltoks: string[]; ptoks: string[]; dtoks: string[];
}

function makeCoord(dim: string, label: string, parentPath: string, terminated: boolean, depth: number, isTotal: boolean, dimId: number, memberId: number): CardCoord {
  const segs = parentPath ? parentPath.split(" > ") : [];
  return { dim, label, parent: parentPath ? segs[segs.length - 1] : "", terminated, depth, isTotal, dimId, memberId,
    ltoks: cardTokens(label), ptoks: cardTokens(parentPath), dtoks: cardTokens(dim) };
}

/** BM25-lite over one table's coordinates (label 1.0, parent path 0.5, dim name 0.3; IDF within the table). */
export function matchCoords(rows: CardCoord[], query: string, k = MAX_COORDS): CardCoord[] {
  const q = [...new Set(cardTokens(query))];
  if (!q.length || !rows.length) return [];
  const qs = new Set(q);
  const n = rows.length;
  const df = new Map<string, number>();
  for (const r of rows) for (const t of new Set([...r.ltoks, ...r.ptoks])) if (qs.has(t)) df.set(t, (df.get(t) ?? 0) + 1);
  if (!df.size) return [];
  const idf = new Map<string, number>();
  for (const [t, c] of df) idf.set(t, Math.log(1 + (n - c + 0.5) / (c + 0.5)) + 0.1);
  const scored: { s: number; depth: number; term: number; i: number; r: CardCoord }[] = [];
  rows.forEach((r, i) => {
    let s = 0;
    const L = new Set(r.ltoks), P = new Set(r.ptoks), D = new Set(r.dtoks);
    for (const t of q) {
      let w = idf.get(t);
      if (w === undefined && D.has(t)) w = 0.5;
      if (w === undefined) continue;
      if (L.has(t)) s += w;
      else if (P.has(t)) s += 0.5 * w;
      else if (D.has(t)) s += 0.3 * w;
    }
    if (s > 0) {
      s /= 1 + 0.05 * Math.max(r.ltoks.length - 3, 0);
      // card.py sums over a Python set, so equal scores can differ in the last bit by hash seed. Rounding makes equal
      // scores tie exactly, so the documented tie-break (depth, terminated, order) decides, the same on every run.
      s = Math.round(s * 1e10) / 1e10;
      scored.push({ s: -s, depth: r.depth, term: r.terminated ? 1 : 0, i, r });
    }
  });
  scored.sort((a, b) => a.s - b.s || a.depth - b.depth || a.term - b.term || a.i - b.i);
  const out: CardCoord[] = [];
  const seen = new Set<string>();
  for (const { r } of scored) {
    const key = `${r.dim}\u0000${r.label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
    if (out.length >= k) break;
  }
  return out;
}

export function coordText(c: CardCoord): string {
  let s = `${clip(c.dim, 60)}: ${clip(c.label, MAX_LABEL_CHARS)}`;
  if (c.parent) s += ` [${clip(c.parent, 60)}]`;
  if (c.terminated) s += " (discontinued)";
  return scrub(s);
}

export interface EnrichedTable {
  pid: string; title?: string; survey?: string; tier?: string; unit_families?: string[]; geo_levels?: string[];
  period_max?: string; frequency?: string; archived?: boolean; aliases?: string[]; not_for?: string[];
  cansim_id?: string; table_number?: string;
}

export function staticFields(t: EnrichedTable): string[] {
  const ids = new Set([t.cansim_id || "", t.table_number || "", t.pid || ""]);
  ids.delete("");
  let title = t.title || "";
  for (const x of ids) title = title.split(x).join("");
  const units = (t.unit_families ?? []).map((u) => UNIT_TEXT[u] ?? u).join(", ") || "not stated";
  const aliases = (t.aliases ?? []).slice(0, MAX_ALIASES).map((a) => clip(a, 80)).join("; ") || "none";
  const notFor = (t.not_for ?? []).slice(0, MAX_NOT_FOR).map((a) => clip(a, 80)).join("; ") || "none";
  return [
    `Title: ${clip(scrub(title), MAX_TITLE_CHARS)}`,
    `Survey: ${scrub(t.survey || "") || "not stated"}`,
    `Scope: ${TIER_TEXT[t.tier || ""] ?? (t.tier || "unknown").split("_").join(" ")}`,
    `Units: ${units}`,
    `Geography: ${geoText(t.geo_levels)}`,
    `Latest: ${latestText(t.period_max, t.frequency)}`,
    `Status: ${t.archived ? "Archived" : "Active"}`,
    `Aliases: ${scrub(aliases)}`,
    `Not for: ${scrub(notFor)}`,
  ];
}

/** Byte source of the coord index: the plain file on disk (fd), or a gunzipped .gz held in memory. */
interface CoordSource { size: number; read(b: Buffer, off: number, len: number, pos: number): number; close(): void }

function coordSource(path: string): CoordSource {
  const fd = openSync(path, "r");
  const magic = Buffer.alloc(2);
  const n = readSync(fd, magic, 0, 2, 0);
  if (!isGzip(path, magic.subarray(0, n))) {
    return { size: fstatSync(fd).size, read: (b, off, len, pos) => readSync(fd, b, off, len, pos), close: () => closeSync(fd) };
  }
  closeSync(fd);
  const mem = readMaybeGz(path); // throws on a corrupt gzip; getCardBuilder catches it
  return { size: mem.length, read: (b, off, len, pos) => mem.copy(b, off, pos, Math.min(pos + len, mem.length)), close: () => {} };
}

/** Card builder over enriched_tables.jsonl + coord_index.tsv (plain or .gz). Coordinate rows are decoded per table on demand. */
export class CardBuilder {
  readonly tables = new Map<string, EnrichedTable>();
  private readonly ranges = new Map<string, [number, number]>();
  private readonly src?: CoordSource;
  private readonly coordCache = new Map<string, CardCoord[]>();
  private readonly staticCache = new Map<string, string[]>();

  constructor(enrichedPath: string, coordPath?: string) {
    for (const l of readTextMaybeGz(enrichedPath).split("\n")) {
      if (!l.trim()) continue;
      let t: EnrichedTable | undefined;
      try { t = cleanCard(JSON.parse(l)); } catch { continue; } // a bad line drops one table, not the builder
      if (t) this.tables.set(t.pid, t);
    }
    if (!coordPath) return;
    // Byte ranges per pid (the TSV is grouped by pid). A plain file stays on disk; rows are decoded per table.
    const src = this.src = coordSource(coordPath);
    const size = src.size;
    const buf = Buffer.allocUnsafe(1 << 22);
    let pos = 0, carry = 0, cur = "", curStart = 0, lineStart = 0;
    while (pos < size) {
      const n = src.read(buf, carry, buf.length - carry, pos);
      if (n <= 0) break;
      const end = carry + n;
      let s = 0;
      for (let i = buf.indexOf(10, 0); i >= 0 && i < end; i = buf.indexOf(10, i + 1)) {
        const tab = buf.indexOf(9, s);
        const pid = buf.toString("latin1", s, tab >= 0 && tab < i ? tab : i);
        if (pid !== cur) {
          if (cur) this.ranges.set(cur, [curStart, lineStart]);
          cur = pid; curStart = lineStart;
        }
        lineStart += i + 1 - s;
        s = i + 1;
      }
      buf.copy(buf, 0, s, end);
      carry = end - s;
      pos += n;
    }
    if (carry) lineStart += carry; // last line without newline
    if (cur) this.ranges.set(cur, [curStart, lineStart]);
  }

  coords(pid: string): CardCoord[] {
    let c = this.coordCache.get(pid);
    if (c) return c;
    c = [];
    const r = this.ranges.get(pid);
    if (r && this.src && this.tables.has(pid)) {
      const b = Buffer.allocUnsafe(r[1] - r[0]);
      this.src.read(b, 0, b.length, r[0]);
      for (const line of b.toString("utf8").split("\n")) {
        if (!line) continue;
        const f = line.split("\t");
        // pid, dim_id, member_id, label, parent_path, dim_name, terminated, depth, is_total, ...
        if (!coordRowOk(f)) continue; // malformed row: skipped
        c.push(makeCoord(f[5], f[3], f[4], f[6] === "1", Number.parseInt(f[7] || "0", 10), f[8] === "1", Number(f[1]), Number(f[2])));
      }
    }
    this.coordCache.set(pid, c);
    return c;
  }

  static(pid: string): string[] {
    let s = this.staticCache.get(pid);
    if (!s) { s = staticFields(this.tables.get(pid)!); this.staticCache.set(pid, s); }
    return s;
  }

  matched(pid: string, query: string): CardCoord[] { return matchCoords(this.coords(pid), query); }

  matches(pid: string, query: string): string[] { return this.matched(pid, query).map(coordText); }

  card(pid: string, query: string): string {
    const m = this.matches(pid, query);
    return [...this.static(pid), `Matches: ${m.length ? m.join("; ") : "none"}`].join(SEP);
  }

  has(pid: string) { return this.tables.has(pid); }

  close() { this.src?.close(); }
}

let cb: { builder: CardBuilder | undefined } | undefined;
export function getCardBuilder(): CardBuilder | undefined {
  const enr = process.env.STATCAN_CARD_ENRICH || process.env.STATCAN_ENRICH;
  const coord = process.env.STATCAN_CARD_COORDS || process.env.STATCAN_MEMBER_INDEX;
  if (!enr) return undefined;
  if (!cb) {
    try { cb = { builder: new CardBuilder(enr, coord) }; } catch (e) {
      console.warn(`warning: card builder files not loaded (${(e as NodeJS.ErrnoException).code ?? (e as Error).name}); no card builder`);
      cb = { builder: undefined };
    }
  }
  return cb.builder;
}

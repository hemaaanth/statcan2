/**
 * The search engine talks to data through this small interface.
 * Production: the DuckDB build (`Db`) + `getCube` + `runView`.
 * Evaluation: cached `/tables/{pid}` and `/cubes/{pid}` JSON + live `POST /api/v1/view` (see api/test/search_eval.ts).
 * Both read the same `tables` fields (search_title, search_dimensions, search_members, search_notes, ...).
 */
import type { Db } from "../db.ts";
import { getCube } from "../cube.ts";
import { runView, type ViewOutcome } from "../view.ts";
import type { CubeInfo, ViewSpec } from "../spec.ts";

/** One queryable table, as stored in the `tables` build table (= `/api/v1/tables/{pid}`.cube). */
export interface TableDoc {
  pid: string;
  title: string;
  search_title: string;
  subjects: string[];
  surveys: string[];
  search_dimensions: string;
  search_members: string;
  search_notes: string;
  cansim_id: string | null;
  archived: string;
  frequency: string;
  period_min: string;
  period_max: string;
  family: string;
  kind: string;
  unit_families: string[];
  place_levels: string[];
  series_count: number;
  /** U2B enrichment (offline): LLM aliases joined by " | ", scope tier, card text for rerankers, "not for" notes. */
  search_aliases?: string;
  tier?: string;
  card_text?: string;
  not_for?: string[];
  /** U2D: member labels of the measure-role dimensions (what the table counts or prices), for picker cards. */
  measures?: string[];
}

export interface SearchBackend {
  /** Cache key for everything derived from the catalog (BM25, gazetteer, vectors). */
  readonly key: string;
  readonly buildId: string;
  readonly normalizedBuildId: string;
  tables(): Promise<TableDoc[]>;
  cube(pid: string): Promise<CubeInfo | undefined>;
  view(spec: ViewSpec, signal?: AbortSignal): Promise<ViewOutcome>;
  /** A vector id (v41690973) -> its table and member ids in dimension order. */
  seriesByVector(vector: string): Promise<{ pid: string; members: Record<string, number> } | undefined>;
}

const str = (v: unknown) => (v === null || v === undefined ? "" : String(v));
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === "string" && v ? [v] : []);
const day = (v: unknown) => (v instanceof Date ? v.toISOString() : str(v)).slice(0, 10);

/** Normalize a `tables` row (DuckDB or API JSON) to a TableDoc. */
export function toTableDoc(r: Record<string, unknown>): TableDoc {
  return {
    pid: str(r.pid),
    title: str(r.title_en),
    search_title: str(r.search_title) || str(r.title_en),
    subjects: list(r.subject_en),
    surveys: list(r.survey_en),
    search_dimensions: str(r.search_dimensions),
    search_members: str(r.search_members),
    search_notes: str(r.search_notes),
    cansim_id: r.cansim_id ? str(r.cansim_id) : null,
    archived: str(r.archived),
    frequency: str(r.frequency_en),
    period_min: day(r.period_min),
    period_max: day(r.period_max),
    family: str(r.family),
    kind: str(r.kind),
    unit_families: list(r.unit_families),
    place_levels: list(r.place_levels),
    series_count: Number(r.series_count) || 0,
  };
}

export function dbBackend(db: Db, opts: { origin?: string } = {}): SearchBackend {
  let docs: Promise<TableDoc[]> | undefined;
  return {
    key: `${db.manifest.build_id}:${db.normalized.build_id}`,
    buildId: db.manifest.build_id,
    normalizedBuildId: db.normalized.build_id,
    tables() {
      docs ??= db.query(`SELECT pid, title_en, search_title, subject_en, survey_en, search_dimensions, search_members, search_notes,
          cansim_id, archived, frequency_en, period_min, period_max, family, kind, unit_families, place_levels, series_count
          FROM tables WHERE queryable ORDER BY pid`).then((rows) => rows.map(toTableDoc));
      docs.catch(() => { docs = undefined; });
      return docs;
    },
    cube: (pid) => getCube(db, pid),
    view: (spec) => runView(db, spec, { origin: opts.origin }),
    async seriesByVector(vector) {
      const row = await db.one("SELECT * FROM series WHERE vector = $1 LIMIT 1", [vector.toLowerCase()]);
      if (!row) return undefined;
      const pid = String(row.pid);
      const cube = await getCube(db, pid);
      if (!cube) return undefined;
      const members: Record<string, number> = {};
      for (const d of cube.dimensions) {
        const id = row[`member_id_${d.id}`];
        if (id !== null && id !== undefined) members[String(d.id)] = Number(id);
      }
      return { pid, members };
    },
  };
}

// Search engine v2 (AKI-123) unit tests. No network: an in-memory backend stands in for DuckDB and /view,
// and the OpenAI key is removed so every LLM step takes its deterministic path.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import type { CubeDimension, CubeInfo, CubeMember, ViewResult, ViewSpec } from "../src/spec.ts";
import type { SearchBackend, TableDoc } from "../src/search/backend.ts";
import type { ViewOutcome } from "../src/view.ts";
import { Bm25 } from "../src/search/bm25.ts";
import { Embedder } from "../src/search/embed.ts";
import { encodeVectorIndex, VectorIndex } from "../src/search/vectors.ts";
import { guardPick, rerankPick } from "../src/search/picker.ts";
import { declineRules, heuristicIntent, parseTime } from "../src/search/intent.ts";
import { Gazetteer } from "../src/search/places.ts";
import { allowed, defaultMember, heuristicSelect, validateSelection, type MemberContext } from "../src/search/members.ts";
import { floorFor, judge, pruneEmpty, specKey, summarize } from "../src/search/validate.ts";
import { capWithin, censusTopic, freqPrior, freshness, headlinePrior, rrf } from "../src/search/hybrid.ts";
import { parseId } from "../src/search/idroute.ts";
import { sameCompare, sameGeo, searchPlan, visibleKey } from "../src/search/engine.ts";
import { tokens } from "../src/search/text.ts";

delete process.env.OPENAI_API_KEY;
process.env.STATCAN_LOCAL_EMBED = "0";
process.env.STATCAN_VECTOR_INDEX = "/nonexistent/table-vectors.f16";
process.env.STATCAN_ALT_BUDGET_MS = "1000";

// ---------------------------------------------------------------- fixtures

let nextId = 0;
function member(label: string, extra: Partial<CubeMember> = {}): CubeMember {
  return { id: ++nextId, label, parent_id: null, depth: 0, roles: [], place_id: null, geo_code: null, classification_code: null,
    note_ids: [], terminated: false, ...extra };
}
function dim(id: number, name: string, role: CubeDimension["role"], members: CubeMember[], def?: number): CubeDimension {
  return { id, name, role, carries_unit: false, note_ids: [], default_member_id: def ?? members[0].id, members };
}
function cube(pid: string, title: string, dimensions: CubeDimension[], extra: Partial<CubeInfo> = {}): CubeInfo {
  return { pid, table_number: `${pid.slice(0, 2)}-${pid.slice(2, 4)}-${pid.slice(4)}-01`, title, family: "wds", kind: "time_series",
    frequency: "Monthly", period_min: "2000-01-01", period_max: "2026-09-01", unit_families: ["count"], units: [], dimensions, url: "", ...extra };
}
function doc(c: CubeInfo, extra: Partial<TableDoc> = {}): TableDoc {
  return {
    pid: c.pid, title: c.title, search_title: c.title, subjects: [], surveys: [],
    search_dimensions: c.dimensions.map((d) => d.name).join(" | "),
    search_members: c.dimensions.flatMap((d) => d.members.map((m) => m.label)).join(" | "),
    search_notes: "", cansim_id: null, archived: "2", frequency: c.frequency ?? "", period_min: c.period_min ?? "",
    period_max: c.period_max ?? "", family: c.family, kind: c.kind, unit_families: c.unit_families,
    place_levels: c.dimensions.some((d) => d.role === "geography") ? ["country", "province"] : [], series_count: 10, ...extra,
  };
}
const geo = (id = 1) => dim(id, "Geography", "geography", [
  member("Canada", { roles: ["country"] }), member("Ontario", { depth: 1, roles: ["province"] }), member("Quebec", { depth: 1, roles: ["province"] }),
  member("Nova Scotia", { depth: 1, roles: ["province"] }),
]);

/** In-memory backend. `last(pid, spec)` decides the last published date of each series (null = no points). */
function memBackend(cubes: CubeInfo[], last: (pid: string, dims: Record<string, number[]>) => string | null, docExtra: Record<string, Partial<TableDoc>> = {}):
  SearchBackend & { views: ViewSpec[] } {
  const by = new Map(cubes.map((c) => [c.pid, c]));
  const views: ViewSpec[] = [];
  return {
    views, key: `mem:${Math.random()}`, buildId: "test", normalizedBuildId: "test",
    async tables() { return cubes.map((c) => doc(c, docExtra[c.pid])); },
    async cube(pid) { return by.get(pid); },
    async seriesByVector() { return undefined; },
    async view(spec): Promise<ViewOutcome> {
      views.push(spec);
      const layer = spec.layers[0];
      const c = by.get(layer.pid)!;
      const fixed: Record<string, number[]> = {};
      let seriesDim: string | undefined;
      for (const [d, sel] of Object.entries(layer.dims)) {
        const m = sel!.members as { eq?: number; in?: number[] };
        fixed[d] = m.in ?? [m.eq!];
        if (sel!.use === "series" && m.in) seriesDim = d;
      }
      const combos = seriesDim ? fixed[seriesDim].map((id) => ({ ...fixed, [seriesDim!]: [id] })) : [fixed];
      const series = combos.map((dims) => {
        const end = last(c.pid, dims);
        return {
          hidden: false,
          coordinate: Object.entries(dims).map(([d, ids]) => ({ dimension_id: Number(d), dimension: d, member_ids: ids, label: "" })),
          points: end ? [["2016-01-01", "2016-01-01", 1], [end, end, 2]] : [["2016-01-01", "2016-01-01", null]],
        };
      });
      return { kind: "ok", result: { series, title: c.title, subtitle: "" } as unknown as ViewResult };
    },
  };
}

// ---------------------------------------------------------------- BM25

test("BM25 is OR-tolerant: one extra or unknown word never empties the results", () => {
  const a = cube("14100287", "Labour force characteristics, monthly", [geo(), dim(2, "Labour force characteristics", "category", [member("Unemployment rate")])]);
  const b = cube("18100004", "Consumer Price Index, monthly", [geo(), dim(2, "Products", "category", [member("All-items")])]);
  const bm = new Bm25([doc(a), doc(b)], 2026);
  assert.equal(bm.search("unemployment rate")[0].pid, "14100287");
  assert.equal(bm.search("unemployment rate zzqx please")[0].pid, "14100287");
  assert.equal(bm.search("consumer price index wobble")[0].pid, "18100004");
});

test("BM25 keeps two-letter tokens and stems", () => {
  assert.ok(tokens("GDP of BC by EI region").includes("bc"));
  assert.ok(tokens("EI claims").includes("ei"));
  const a = cube("14100005", "Employment Insurance (EI) beneficiaries", [geo(), dim(2, "Type", "category", [member("Regular benefits")])]);
  const b = cube("36100434", "Gross domestic product by industry", [geo(), dim(2, "Prices", "category", [member("Chained dollars")])]);
  const bm = new Bm25([doc(a), doc(b)], 2026);
  assert.equal(bm.search("ei")[0]?.pid, "14100005");
  assert.equal(bm.search("beneficiary")[0]?.pid, "14100005"); // stemmed singular matches "beneficiaries"
});

test("RRF fuses ranked lists with weights", () => {
  assert.deepEqual(rrf([["a", "b", "c"], ["b", "c"]], [1, 1]), ["b", "c", "a"]);
  assert.equal(rrf([["a", "b"], ["b", "a"]], [1, 0.1])[0], "a");
});

// ---------------------------------------------------------------- vectors + ONNX

test("f16 vector index round-trips and searches by cosine", () => {
  const unit = (xs: number[]) => { const n = Math.hypot(...xs); return Float32Array.from(xs.map((x) => x / n)); };
  const buf = encodeVectorIndex({ model: "t", dim: 3, count: 2, pids: ["p1", "p2"] } as never, [unit([1, 0, 0]), unit([0, 1, 1])]);
  const idx = VectorIndex.decode(buf);
  assert.equal(idx.search(unit([0, 1, 0.9]), 2)[0].pid, "p2");
  assert.equal(idx.search(unit([1, 0.1, 0]), 2, (p) => p !== "p1")[0].pid, "p2"); // filter honoured
});

test("ONNX embedder is optional and, when bundled, gives normalized 384-d query vectors", async (t) => {
  assert.equal(await Embedder.load("/nonexistent/model"), undefined); // missing model -> clean fallback
  const dir = Embedder.modelDir();
  if (!Embedder.available(dir)) { t.skip(`model not present at ${dir}`); return; }
  const e = (await Embedder.load(dir))!;
  const [a, b, c] = await Promise.all([e.query("unemployment rate"), e.query("jobless rate"), e.query("milk prices")]);
  assert.equal(a.length, 384);
  const dot = (x: Float32Array, y: Float32Array) => x.reduce((s, v, i) => s + v * y[i], 0);
  assert.ok(Math.abs(dot(a, a) - 1) < 1e-3);
  assert.ok(dot(a, b) > dot(a, c));
});

// ---------------------------------------------------------------- picker guard

test("picker guard rejects ids that were not shown and records them", () => {
  const shown = ["14100287", "14100355", "14100017"];
  const p = guardPick({ primary: "c1", secondary: "c9", alternatives: [{ id: "c0", angle: "by age" }, { id: "99999999", angle: "x" }, { id: "c1", angle: "dup" }], reason: "r" }, shown);
  assert.equal(p.primary, "14100355");
  assert.equal(p.secondary, null);
  assert.deepEqual(p.alternatives.map((a) => a.pid), ["14100287"]);
  assert.deepEqual(p.dropped, ["c9", "99999999"]);
  assert.deepEqual(p.order, ["14100355", "14100287", "14100017"]);
  const bad = guardPick({ primary: "12345678", secondary: null, alternatives: [], reason: "" }, shown);
  assert.equal(bad.primary, null);
  assert.equal(bad.none, false); // invalid id is not a refusal; the engine falls back to rerank order
  assert.equal(guardPick({ primary: "none", secondary: null, alternatives: [], reason: "" }, shown).none, true);
  assert.equal(rerankPick(shown).primary, "14100287");
});

// ---------------------------------------------------------------- refusal gate

test("refusal gate: why, forecast, private, foreign, how-to and vague queries", () => {
  assert.equal(declineRules("why did rent go up in toronto")?.status, "no_match");
  assert.equal(declineRules("unemployment forecast for next year")?.status, "no_match");
  assert.equal(declineRules("how much does my neighbour earn")?.status, "no_match");
  assert.equal(declineRules("us unemployment rate")?.status, "no_match");
  assert.equal(declineRules("how to file taxes in canada")?.status, "no_match");
  assert.equal(declineRules("weather in toronto")?.status, "no_match");
  assert.equal(declineRules("the")?.status, "need_more");
  assert.equal(declineRules("unemployment rate"), undefined);
  assert.equal(declineRules("imports from the united states"), undefined); // trade with a foreign country is Canadian data
  assert.equal(declineRules("population projections"), undefined);
});

test("time phrases map to windows", () => {
  assert.equal(parseTime("rent since covid", 2026).time?.from?.slice(0, 4), "2020");
  assert.equal(parseTime("cpi last two years", 2026).time?.preset, "2Y");
  const t50 = parseTime("population over the last 50 years", 2026).time!;
  assert.ok(t50.preset === "max" || t50.from?.startsWith("1976"));
});

// ---------------------------------------------------------------- members

test("default member prefers the headline total, the country, and never an error measure", () => {
  const hh = dim(2, "Select housing-vulnerable populations", "category", [
    member("All households"), member("Total, one-parent one-family households", { roles: ["total"] }), member("Men+ living alone", { depth: 1 })]);
  assert.equal(defaultMember(hh).label, "All households");
  const g = dim(1, "Geography", "category", [member("St. John's, Newfoundland and Labrador"), member("Canada")]);
  assert.equal(defaultMember(g).label, "Canada"); // geography detected by name even when tagged "category"
  const st = dim(3, "Statistics", "measure", [member("Low 95% confidence interval"), member("Estimate")]);
  assert.equal(defaultMember(st).label, "Estimate");
});

test("member guard blocks inverse and error members unless asked", () => {
  assert.equal(allowed("Not in the labour force", "labour force"), false);
  assert.equal(allowed("Not in the labour force", "people not in the labour force"), true);
  assert.equal(allowed("Standard error of estimate", "average wage"), false);
  assert.equal(allowed("Coefficient of variation", "coefficient of variation of wages"), true);
});

function wageCube() {
  return cube("14100064", "Employee wages by industry", [geo(),
    dim(2, "Wages", "category", [member("Average hourly wage rate"), member("Number of employees"), member("Standard error of average hourly wage")]),
    dim(3, "Sex", "category", [member("Both sexes"), member("Men+"), member("Women+")]),
  ]);
}
const ctxFor = (q: string, gaz = new Gazetteer(new Map())): MemberContext => {
  const intent = heuristicIntent(q, gaz);
  return { q, intent, hints: [intent.topic, ...intent.member_hints] };
};

test("member validator drops unshown ids, error measures, and swaps headcount for dollars", () => {
  const c = wageCube();
  const ctx = ctxFor("how much do workers make");
  const base = heuristicSelect(c, ctx);
  const [wage, count, se] = c.dimensions[1].members;
  const shown = new Map([[2, c.dimensions[1].members], [3, c.dimensions[2].members]]);
  const r1 = validateSelection({ dims: [{ dim: "2", members: [String(count.id)] }, { dim: "3", members: ["9999"] }, { dim: "7", members: ["1"] }], series_dim: null, reason: "" },
    c, shown, base, ctx);
  assert.equal(r1.selection.picks.get(2)?.[0].id, wage.id); // headcount -> dollars
  assert.ok(r1.dropped.includes("d3:9999") && r1.dropped.includes("dim 7"));
  const r2 = validateSelection({ dims: [{ dim: "2", members: [String(se.id)] }], series_dim: null, reason: "" }, c, shown, base, ctx);
  assert.notEqual(r2.selection.picks.get(2)?.[0].id, se.id);
  assert.ok(r2.dropped.some((d) => d.includes("Standard error")));
});

test("member validator accepts dimension names and member labels the model sometimes returns", () => {
  const c = wageCube();
  const ctx = ctxFor("wages of women");
  const base = heuristicSelect(c, ctx);
  const shown = new Map([[2, c.dimensions[1].members], [3, c.dimensions[2].members]]);
  const women = c.dimensions[2].members[2];
  const r = validateSelection({ dims: [{ dim: "Sex", members: ["Women+"] }, { dim: "dim 2", members: [`${c.dimensions[1].members[0].id}: Average hourly wage rate`] }],
    series_dim: null, reason: "" }, c, shown, base, ctx);
  assert.deepEqual(r.dropped, []);
  assert.equal(r.selection.picks.get(3)?.[0].id, women.id);
  assert.equal(r.selection.picks.get(2)?.[0].label, "Average hourly wage rate");
});

test("rerank priors: seasonally adjusted headline beats unadjusted; census loses to a current estimate; title frequency", () => {
  const sa = doc(cube("14100287", "Labour force characteristics, monthly, seasonally adjusted and trend-cycle", [geo()]));
  const un = doc(cube("14100374", "Employment and unemployment rate, monthly, unadjusted for seasonality", [geo()]));
  const sup = doc(cube("14100077", "Supplementary unemployment rates, monthly, unadjusted for seasonality", [geo()]));
  assert.ok(headlinePrior(sa) > headlinePrior(un) && headlinePrior(un) > headlinePrior(sup));
  const ma = doc(cube("14100380", "Labour force characteristics, three-month moving average, seasonally adjusted", [geo()]));
  assert.ok(headlinePrior(ma, true) > headlinePrior(ma, false)); // city data only exists as moving averages
  const now = new Date("2026-12-01");
  const census = doc(cube("98100009", "Population and dwelling counts", [geo()], { family: "census_2021", period_max: "2021-12-31" }));
  const est = doc(cube("17100009", "Population estimates, quarterly", [geo()], { frequency: "Occasional", period_max: "2026-07-01" }));
  assert.ok(freshness(est, now) > freshness(census, now));
  assert.equal(freqPrior(est), 0.7); // "Occasional" but the title says quarterly
});

test("comparison keeps both sides in one series dimension", () => {
  const c = wageCube();
  const ctx = ctxFor("wages men vs women");
  const sel = heuristicSelect(c, ctx);
  assert.equal(sel.seriesDim, 3);
  assert.deepEqual(sel.picks.get(3)?.map((m) => m.label), ["Men+", "Women+"]);
});

// ---------------------------------------------------------------- freshness validator

test("freshness floor rejects series ending in 2019 unless the query is historical", () => {
  const f = floorFor({ census: false, historical: false, year: 2026 });
  const s = (last: string | null) => ({ ok: true, series: 1, visible: 1, empty: 0, emptyKeys: [], nonnull: last ? 5 : 0, last, first: "2000-01-01" });
  assert.equal(judge(s("2026-08-01"), f), "good");
  assert.equal(judge(s("2021-06-01"), f), "stale_ok");
  assert.equal(judge(s("2019-12-01"), f), "stale");
  assert.equal(judge(s(null), f), "empty");
  const old = floorFor({ census: false, historical: true, to: "1999", year: 2026 });
  assert.equal(judge(s("1999-06-01"), old), "good");
  assert.equal(judge(s("1998-03-01"), old), "stale_ok");
  assert.equal(judge(s("1990-12-01"), old), "stale");
  assert.equal(judge({ ...s("2026-01-01"), empty: 1, visible: 2 }, f), "partial");
  assert.equal(floorFor({ census: true, historical: false, year: 2026 }).floor, "2021-01-01");
});

test("empty series members are pruned from the series dimension", () => {
  const spec: ViewSpec = { v: 1, layers: [{ pid: "1", dims: { "1": { use: "series", members: { in: [1, 2, 3] } } } }] } as ViewSpec;
  const view = { series: [1, 2, 3].map((id) => ({ hidden: false, coordinate: [{ dimension_id: 1, member_ids: [id] }],
    points: id === 2 ? [["2020-01-01", "2020-01-01", null]] : [["2026-01-01", "2026-01-01", 4]] })) } as unknown as ViewResult;
  const sum = summarize(view);
  assert.equal(sum.empty, 1);
  assert.deepEqual(pruneEmpty(spec, sum)!.layers[0].dims["1"]!.members, { in: [1, 3] });
});

// ---------------------------------------------------------------- ids

test("ID router recognizes table numbers, CANSIM ids and vectors", () => {
  const cat = { byPid: new Map([["18100004", {} as TableDoc]]), cansim: new Map([["326-0020", "18100004"]]) };
  assert.deepEqual(parseId("18-10-0004-01", cat), { kind: "table_number", pid: "18100004" });
  assert.deepEqual(parseId("cansim 326-0020", cat), { kind: "cansim", pid: "18100004" });
  assert.deepEqual(parseId("v41690973", cat), { kind: "vector?", vector: "v41690973" });
  assert.equal(parseId("99-99-9999", cat), undefined);
});

// ---------------------------------------------------------------- engine (offline, in-memory backend)

function engineFixture() {
  nextId = 1000;
  const stale = cube("32100001", "Milk production on dairy farms, historical", [geo(), dim(2, "Milk", "category", [member("Milk production, total", { roles: ["total"] })])]);
  // The catalog says it is current; only the view shows the data stopped in 2018.
  const fresh = cube("32100113", "Milk production and utilization", [geo(), dim(2, "Dairy distribution", "measure", [
    member("Milk production, total", { roles: ["total"] }), member("Farm home consumed", { depth: 1 })])]);
  const alts = ["32100112", "32100483", "32100485", "32100136", "32100109", "32100247"].map((pid, i) =>
    cube(pid, `Dairy milk production table ${i}`, [geo(), dim(2, "Product", "category", [member("Milk production, total", { roles: ["total"] })])]));
  const all = [stale, fresh, ...alts];
  const farmHome = fresh.dimensions[1].members[1].id;
  return { all, stale, fresh, farmHome };
}

test("engine: stale table is rejected, stale member recovered with defaults, alternatives deduped", async () => {
  const { all, stale, fresh, farmHome } = engineFixture();
  const b = memBackend(all, (pid, dims) => {
    if (pid === stale.pid) return "2018-12-01";
    if (pid === fresh.pid && dims["2"]?.[0] === farmHome) return "2012-12-01"; // terminated member series
    if (pid === "32100247") return "2017-01-01"; // stale alternative: dropped
    return "2026-06-01";
  }, { [stale.pid]: { search_title: "Dairy farm milk production" } });
  const r = await searchPlan(b, "dairy farm milk production");
  assert.equal(r.status, "ok");
  assert.equal(r.spec!.layers[0].pid, fresh.pid);
  const ends = r.steps.filter((s) => s.question === "validation").map((s) => s.answer);
  assert.ok(ends.some((a) => a.startsWith(`${stale.pid} `) && /stale/.test(a)), ends.join("\n"));
  assert.ok(r.alternatives.length >= 3 && r.alternatives.length <= 5);
  const altPids = r.alternatives.map((a) => a.spec.layers[0].pid);
  assert.equal(new Set(altPids).size, altPids.length);
  assert.ok(!altPids.includes(fresh.pid) && !altPids.includes("32100247") && !altPids.includes(stale.pid));
  assert.equal(new Set(r.alternatives.map((a) => specKey(a.spec))).size, r.alternatives.length);
  assert.equal(r.planner, "heuristic");
  assert.ok(typeof r.timings.total === "number");
});

test("engine: refusals and short input answer without retrieval", async () => {
  const { all } = engineFixture();
  const b = memBackend(all, () => "2026-01-01");
  const why = await searchPlan(b, "why did milk production go up");
  assert.equal(why.status, "no_match");
  assert.ok(why.reason);
  assert.equal((await searchPlan(b, "c")).status, "need_more");
  assert.equal(b.views.length, 0);
});

test("engine: table number routes straight to the table", async () => {
  const { all, fresh } = engineFixture();
  const b = memBackend(all, () => "2026-01-01");
  const r = await searchPlan(b, "32-10-0113-01");
  assert.equal(r.status, "ok");
  assert.equal(r.spec!.layers[0].pid, fresh.pid);
  assert.equal(r.steps[0].question, "route");
});

test("engine: no current data anywhere is a no_match, not a stale chart", async () => {
  const { all } = engineFixture();
  const b = memBackend(all, () => "2015-01-01");
  const r = await searchPlan(b, "dairy farm milk production");
  assert.equal(r.status, "no_match");
});

test("bundled vector index matches the catalog when present", { skip: !existsSync(new URL("../../data/ref/table-vectors-bge-small.f16", import.meta.url)) }, () => {
  const idx = VectorIndex.load(new URL("../../data/ref/table-vectors-bge-small.f16", import.meta.url).pathname)!;
  assert.equal(idx.header.dim, 384);
  assert.ok(idx.header.count > 8000);
});

test("gazetteer ignores common words that are also small place names", () => {
  const places = ["Price, Quebec", "Major, Saskatchewan", "Halifax, Nova Scotia", "Kelowna, British Columbia"];
  // A place must appear in at least three tables to enter the gazetteer.
  const g = Gazetteer.fromTables(["17100142", "17100143", "17100144"].map((pid) =>
    doc(cube(pid, "Population estimates, census subdivisions", [dim(1, "Geography", "geography", places.map((l) => member(l)))]))));
  assert.deepEqual(g.find("average price of milk").map((h) => h.label), []);
  assert.deepEqual(g.find("major crimes in kelowna").map((h) => h.label), ["Kelowna"]);
  assert.deepEqual(g.find("unemployment in halifax").map((h) => h.label), ["Halifax"]);
});

test("parallel intent: the early rule-reading search stands only for the same places and comparison", () => {
  const gaz = new Gazetteer(new Map());
  const a = heuristicIntent("unemployment rate", gaz);
  assert.ok(sameGeo(a, { ...a }));
  assert.ok(sameGeo({ ...a, places: ["Ontario"] }, { ...a, places: ["ontario"] }));
  assert.ok(!sameGeo(a, { ...a, places: ["Ontario"] }));
  assert.ok(!sameGeo(a, { ...a, geo_scope: "by_province" }));
  assert.ok(sameCompare({ ...a, compare: ["Men", "women"] }, { ...a, compare: ["women", "men"] }));
  assert.ok(!sameCompare(a, { ...a, compare: ["public", "private"] }));
});

test("alternatives that look the same (title + series names) share one visible key", () => {
  const v = (title: string, names: string[]) => ({ title, series: names.map((name) => ({ name })) }) as unknown as ViewResult;
  assert.equal(visibleKey(v("Housing starts", ["Canada", "Ontario"])), visibleKey(v("housing starts ", ["ontario", "Canada"])));
  assert.notEqual(visibleKey(v("Housing starts", ["Canada"])), visibleKey(v("Housing completions", ["Canada"])));
  assert.notEqual(visibleKey(undefined), visibleKey(undefined));
});

test("census cap keeps current estimates in view; census topics are not capped", () => {
  const list = ["c1", "c2", "c3", "e1", "c4", "e2", "e3"];
  assert.deepEqual(capWithin(list, (x) => x.startsWith("c"), 2, 4), ["c1", "c2", "e1", "e2", "c3", "c4", "e3"]);
  assert.deepEqual(capWithin(["e1", "c1"], (x) => x.startsWith("c"), 0, 1), ["e1", "c1"]);
  assert.ok(censusTopic("mother tongue in Montréal"));
  assert.ok(censusTopic("population by visible minority"));
  assert.ok(!censusTopic("immigration"));
  assert.ok(!censusTopic("median household income by CMA"));
});

test("comparison words are not search words", () => {
  const i = heuristicIntent("public vs private sector employment", new Gazetteer(new Map()));
  assert.equal(i.search_phrases[0], "public private sector employment");
  assert.deepEqual(i.compare, ["public", "private sector employment"]);
  assert.equal(heuristicIntent("average rent in", new Gazetteer(new Map())).search_phrases[0], "average rent");
});

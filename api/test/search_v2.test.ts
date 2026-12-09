// Search engine v2 (AKI-123) unit tests. No network: an in-memory backend stands in for DuckDB and /view,
// and the OpenAI key is removed so every LLM step takes its deterministic path.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CubeDimension, CubeInfo, CubeMember, ViewResult, ViewSpec } from "../src/spec.ts";
import type { SearchBackend, TableDoc } from "../src/search/backend.ts";
import type { ViewOutcome } from "../src/view.ts";
import { Bm25 } from "../src/search/bm25.ts";
import { Embedder } from "../src/search/embed.ts";
import { encodeVectorIndex, VectorIndex } from "../src/search/vectors.ts";
import { askedFamily, bindFallbackModel, guardBind, guardPick, pickAndBind, rerankPick, topicRelevant } from "../src/search/picker.ts";
import { chatJson, LlmError, llmErrorCode, reasoningEffort } from "../src/search/openai.ts";
import { categorySides, comparedSpan, declineRules, heuristicIntent, parseIndexBase, parseTime, parseTransform, readModelTime, acronymTopic, timeOnlySide } from "../src/search/intent.ts";
import { Gazetteer } from "../src/search/places.ts";
import { allowed, buildSpec, checkAsk, defaultMember, freshSiblings, hardIssue, headlineSelection, heuristicSelect, repairAsk, validateSelection, type MemberContext,
  type Selection } from "../src/search/members.ts";
import { floorFor, judge, pruneEmpty, specKey, summarize } from "../src/search/validate.ts";
import { capWithin, censusTopic, freqPrior, freshness, headlinePrior, mergeRanked, rerank, rrf, strongMatch } from "../src/search/hybrid.ts";
import { getCatalog } from "../src/search/catalog.ts";
import { parseId } from "../src/search/idroute.ts";
import { intEnv, MEMBERS_CALLS, mergeBind, sameCompare, sameGeo, searchPlan, visibleKey } from "../src/search/engine.ts";
import { timeSpentAsk, verifyView } from "../src/search/verify.ts";
import { latestPeriodStart, unaskedPick } from "../src/search/members.ts";
import type { Coord } from "../src/search/memindex.ts";
import { tokens } from "../src/search/text.ts";
import { conceptsLoaded } from "../src/planner.ts";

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
  const ctx = ctxFor("how much do workers earn");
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
  assert.equal(r.status, "ok", JSON.stringify(r.steps, null, 0) + r.reason);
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

// ---------------------------------------------------------------- v2 fixes (retrieval merge, ask guard, index base)

test("index base: \"indexed to 2015\" and \"2015=100\" set the base, never the time window", () => {
  assert.equal(parseIndexBase("house prices indexed to 2015").base, "2015");
  assert.equal(parseIndexBase("cpi 2002=100").base, "2002");
  assert.equal(parseIndexBase("cpi since 2015").base, null);
  const i = heuristicIntent("gdp indexed to 2015", new Gazetteer(new Map()));
  assert.equal(i.index_base, "2015");
  const spec = buildSpec(wageCube(), heuristicSelect(wageCube(), ctxFor("wages")), { ...i, time: null });
  assert.equal(spec.transform, "index_first");
  assert.equal(spec.index_base, "2015");
  assert.equal(spec.time.from, "2015"); // the 10-year default window would start after the base
});

test("\"how much\" alone does not mean earnings", () => {
  const i = heuristicIntent("how much milk is produced", new Gazetteer(new Map()));
  assert.ok(![...i.search_phrases, ...i.member_hints, i.topic].join(" ").match(/earn|wage|income/));
});

const sel = (pid: string, picks: [number, CubeMember[]][] = [], seriesDim: number | null = null): Selection =>
  ({ pid, picks: new Map(picks), seriesDim, notes: [], source: "heuristic" });

test("ask guard: a table without the requested product is rejected, never shown on its default product", () => {
  const products = dim(2, "Products", "category", ["Beef", "Pork", "Chicken", "Eggs", "Butter", "Apples"].map((l) => member(l)));
  const c = cube("18100245", "Monthly average retail prices for selected products", [geo(), products], { unit_families: ["currency"] });
  const issues = checkAsk(c, heuristicSelect(c, ctxFor("price of saffron")), ctxFor("price of saffron"));
  assert.ok(issues.some(hardIssue), issues.join("; "));
  assert.deepEqual(checkAsk(c, heuristicSelect(c, ctxFor("price of butter")), ctxFor("price of butter")), []);
  const placeIssues = checkAsk(c, sel(c.pid), { ...ctxFor("price of butter"), intent: { ...ctxFor("price of butter").intent, places: ["Alberta"] } });
  assert.ok(placeIssues.some((x) => x.startsWith("place not in")) && placeIssues.some(hardIssue));
});

test("repairAsk puts a requested category left on the total; headlineSelection keeps geography and the series", () => {
  const c = wageCube();
  const ctx = ctxFor("wages of women");
  const [, on, qc] = c.dimensions[0].members;
  const base = sel(c.pid, [[1, [on]]]);
  assert.ok(checkAsk(c, base, ctx).some((x) => x.startsWith("requested category not selected")));
  const fixed = repairAsk(c, base, ctx)!;
  assert.equal(fixed.picks.get(3)?.[0].label, "Women+");
  assert.deepEqual(checkAsk(c, fixed, ctx), []);
  assert.equal(repairAsk(c, fixed, ctx), undefined);
  const s = sel(c.pid, [[1, [on, qc]], [3, [c.dimensions[2].members[2]]], [2, [c.dimensions[1].members[1]]]], 1);
  const h = headlineSelection(c, s);
  assert.deepEqual([...h.picks.keys()], [1]);
});

test("secondary table: a comparison across two tables builds a two-layer spec", () => {
  const a = wageCube();
  const b = cube("14100287", "Labour force characteristics", [geo(), dim(2, "Labour force characteristics", "category", [member("Employment"), member("Unemployment rate")])]);
  const i = heuristicIntent("wages vs employment", new Gazetteer(new Map()));
  const spec = buildSpec(a, sel(a.pid), i, [{ cube: b, sel: sel(b.pid) }]);
  assert.deepEqual(spec.layers.map((l) => l.pid), ["14100064", "14100287"]);
});

test("merged slate: identical readings keep the single-reading order; a second pool adds its tables", async () => {
  const cs = [
    cube("14100287", "Labour force characteristics, monthly, seasonally adjusted", [geo()]),
    cube("14100064", "Employee wages by industry, annual", [geo()], { frequency: "Annual" }),
    cube("14100023", "Labour force characteristics by industry, annual", [geo()], { frequency: "Annual" }),
    cube("14100355", "Employment by industry, monthly, seasonally adjusted", [geo()]),
  ];
  const cat = await getCatalog(memBackend(cs, () => "2026-09-01"));
  const input = { phrases: ["employment"], places: [], byProvince: false, core: tokens("employment"), censusOk: false };
  const pool = ["14100287", "14100023", "14100355"];
  assert.deepEqual(mergeRanked(cat, [pool, pool], input).map((r) => r.pid), rerank(cat, pool, input).map((r) => r.pid));
  const both = mergeRanked(cat, [pool, ["14100064", "14100355"]], input).map((r) => r.pid);
  assert.equal(new Set(both).size, 4);
  assert.ok(both.indexOf("14100355") < both.indexOf("14100064")); // in both pools beats one pool
  const r = rerank(cat, ["14100355"], input)[0];
  assert.ok(strongMatch(cat, r, tokens("employment")), JSON.stringify(r));
  assert.ok(!strongMatch(cat, rerank(cat, ["14100355"], { ...input, core: tokens("employment wages tips") })[0], tokens("employment wages tips")));
});

test("merged slate: a strong table found by one pool is not buried under weak tables found by both", async () => {
  const strong = cube("14100287", "Labour force characteristics, monthly, seasonally adjusted", [geo()]);
  const weak = Array.from({ length: 30 }, (_, i) => cube(`3610${String(100 + i)}0`, `Gross domestic product table ${i}, annual`, [geo()],
    { frequency: "Annual", period_max: "2015-01-01" }));
  const cat = await getCatalog(memBackend([strong, ...weak], () => "2026-09-01"));
  const input = { phrases: ["labour force"], places: [], byProvince: false, core: tokens("labour force"), censusOk: false };
  const ids = weak.map((c) => c.pid);
  const merged = mergeRanked(cat, [[...ids.slice(0, 4), strong.pid, ...ids.slice(4)], ids], input).map((r) => r.pid);
  assert.equal(merged[0], strong.pid);
});

test("model time: ranges, single years and presets; nothing said is null", () => {
  assert.deepEqual(readModelTime("2012.."), { from: "2012" });
  assert.deepEqual(readModelTime("..2019"), { to: "2019" });
  assert.deepEqual(readModelTime("2020"), { from: "2020", to: "2020" });
  assert.deepEqual(readModelTime("10Y"), { preset: "10Y" });
  assert.equal(readModelTime(null), null);
  assert.equal(readModelTime("soon"), null);
});

test("fresh siblings: a fixed member's current relatives in the same dimension, never terminated ones", () => {
  const total = member("Milk production, total");
  const sold = member("Milk sold off farms, total", { depth: 1 });
  const old = member("Milk for ice cream", { depth: 1, terminated: true });
  const c = cube("32100113", "Milk production and utilization", [geo(), dim(2, "Supply and disposition", "category", [total, sold, old, member("Cheese")])]);
  const fs = freshSiblings(c, sel(c.pid))!;
  assert.equal(fs.dim, 2);
  assert.equal(fs.current.label, total.label);
  assert.deepEqual(fs.siblings.map((m) => m.label), [sold.label]);
  assert.equal(freshSiblings(c, sel(c.pid, [], 2)), undefined); // the series dimension is not a fixed member
});

test("a known acronym in the query fixes the topic", () => {
  assert.equal(acronymTopic("nhpi", "household income"), "new housing price index");
  assert.equal(acronymTopic("cpi food", "consumer price index for food"), "consumer price index for food");
  assert.equal(acronymTopic("rent in toronto", "rent"), "rent");
});

test("reasoning effort: gpt-5.x uses none, older gpt-5 uses minimal, env overrides", () => {
  const prev = process.env.STATCAN_REASONING_EFFORT;
  delete process.env.STATCAN_REASONING_EFFORT;
  assert.equal(reasoningEffort("gpt-5.4-mini"), "none");
  assert.equal(reasoningEffort("gpt-5-nano"), "minimal");
  process.env.STATCAN_REASONING_EFFORT = "low";
  assert.equal(reasoningEffort("gpt-5.4-mini"), "low");
  if (prev === undefined) delete process.env.STATCAN_REASONING_EFFORT; else process.env.STATCAN_REASONING_EFFORT = prev;
});

// ---------------------------------------------------------------- U2E: one pick_and_bind call

/** Run `fn` with a fake Cerebras key and a stubbed chat endpoint; `answer(body)` returns the model's JSON (or an HTTP error). */
async function withModel<T>(answer: (body: { model: string; messages: { content: string }[] }) => unknown, fn: (calls: string[]) => Promise<T>,
  env: Record<string, string> = {}): Promise<T> {
  const saved = { ...process.env };
  const realFetch = globalThis.fetch;
  const calls: string[] = [];
  Object.assign(process.env, { CEREBRAS_API_KEY: "test-key", STATCAN_BIND_MODEL: "cerebras:gpt-oss-120b", ...env });
  globalThis.fetch = (async (url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    calls.push(`${url} ${body.model}`);
    const a = answer(body);
    if (typeof a === "number") return new Response(JSON.stringify({ error: { message: "down" } }), { status: a });
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(a) } }], usage: { prompt_tokens: 100, completion_tokens: 20 } }));
  }) as typeof fetch;
  try { return await fn(calls); } finally {
    globalThis.fetch = realFetch;
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}
const coord = (pid: string, dimId: number, memberId: number, label: string): Coord =>
  ({ pid, dimId, dimName: `Dim ${dimId}`, memberId, label, path: label, terminated: false, total: false, depth: 0, score: 1, phrase: label });
const bindAnswer = (x: Record<string, unknown>) => ({ action: "chart", pid: "none", geo: null, transform: "none", since: null, member_picks: [], alt_pids: [], reason: "", ...x });

test("pick_and_bind: one call returns table, members and alternatives; ids are guarded and no PID digits reach the model", async () => {
  nextId = 2000;
  const wage = wageCube();
  const lfs = cube("14100287", "Labour force characteristics, monthly", [geo(), dim(2, "Characteristics", "category", [member("Unemployment rate")])]);
  const cpi = cube("18100004", "Consumer Price Index, monthly", [geo(), dim(2, "Products", "category", [member("All-items")])]);
  const docs = new Map([wage, lfs, cpi].map((c) => [c.pid, doc(c)]));
  const women = wage.dimensions[2].members[2];
  const coords = new Map([[wage.pid, [coord(wage.pid, 3, women.id, "Women+")]]]);
  const intent = heuristicIntent("average hourly wages of women", new Gazetteer(new Map()));
  const slate = [lfs.pid, wage.pid, cpi.pid];
  const r = await withModel((body) => {
    const user = body.messages[1].content;
    assert.ok(!/\d{8}/.test(user), "PID digits in model input");
    assert.ok(user.includes(`d3=m${women.id}`), "carried coordinate ids on the card");
    return bindAnswer({ pid: "c1", member_picks: [{ dim: "d3", members: [`m${women.id}`, "m999999"] }], alt_pids: ["c0", "c2", "c9"], transform: "pct_change_yoy" });
  }, async (calls) => {
    const out = await pickAndBind("average hourly wages of women", intent, slate, docs, coords);
    assert.equal(calls.length, 1);
    return out;
  });
  assert.equal(r.bind.action, "chart");
  assert.equal(r.bind.pick.primary, wage.pid);
  assert.deepEqual([...r.bind.members], [[3, [women.id]]]);
  assert.ok(r.bind.pick.dropped.some((d) => d.includes("m999999")) && r.bind.pick.dropped.includes("c9"));
  assert.deepEqual(r.bind.pick.alternatives.map((a) => a.pid), [lfs.pid, cpi.pid]);
  assert.equal(r.bind.transform, "pct_change_yoy");
  assert.equal(r.usage?.label, "pick_and_bind");
});

test("pick_and_bind: Cerebras failure retries once on OpenAI; no OpenAI key means the rerank order", async () => {
  nextId = 2100;
  const a = cube("14100287", "Labour force characteristics, monthly", [geo()]);
  const b = cube("14100064", "Employee wages by industry", [geo()]);
  const docs = new Map([a, b].map((c) => [c.pid, doc(c)]));
  const intent = heuristicIntent("unemployment", new Gazetteer(new Map()));
  const answer = (body: { model: string }) => (body.model === "gpt-oss-120b" ? 503 : bindAnswer({ pid: "c1" }));
  const r = await withModel(answer, async (calls) => {
    const out = await pickAndBind("unemployment", intent, [a.pid, b.pid], docs, new Map());
    assert.equal(calls.length, 2);
    assert.ok(calls[1].includes("api.openai.com"));
    return out;
  }, { OPENAI_API_KEY: "test-openai" });
  assert.equal(r.bind.pick.primary, b.pid);
  assert.ok(r.failed && r.usage);
  const r2 = await withModel(answer, () => pickAndBind("unemployment", intent, [a.pid, b.pid], docs, new Map()));
  assert.equal(r2.bind.pick.primary, a.pid);
  assert.ok(r2.error);
  assert.equal(bindFallbackModel("gpt-5.4-mini"), null);
});

test("guardBind: action, transform and since are checked; clarify keeps alternatives and no primary", () => {
  const shown = ["14100287", "14100064"];
  const g = guardBind(bindAnswer({ action: "clarify", pid: "c0", alt_pids: ["c0", "c1"], transform: "bogus", since: "last year", geo: "null" }) as never, shown, new Map());
  assert.equal(g.action, "clarify");
  assert.equal(g.pick.primary, null);
  assert.equal(g.transform, null);
  assert.equal(g.since, null);
  assert.equal(g.geo, null);
  assert.deepEqual(g.pick.alternatives.map((a) => a.pid), shown);
  assert.equal(guardBind(bindAnswer({ pid: "c7" }) as never, shown, new Map()).action, "clarify");
  assert.equal(guardBind(bindAnswer({ pid: "c1", since: "2019-03" }) as never, shown, new Map()).since, "2019-03");
});

test("mergeBind: a place, time or transform the rules read always wins; the model only fills gaps", () => {
  const gaz = new Gazetteer(new Map());
  const h = heuristicIntent("housing starts", gaz);
  const m = mergeBind(h, { geo: "provinces", since: "2015", transform: "pct_change_yoy" }, gaz);
  assert.equal(m.geo_scope, "by_province");
  assert.equal(m.time?.from?.slice(0, 4), "2015");
  assert.equal(m.transform, "pct_change_yoy");
  const h2 = heuristicIntent("housing starts year over year since 2010", gaz);
  assert.ok(h2.time && h2.transform && h2.transform !== "level", JSON.stringify(h2));
  const m2 = mergeBind(h2, { geo: null, since: "2015", transform: "index_first" }, gaz);
  assert.equal(m2.time, h2.time);
  assert.equal(m2.transform, h2.transform);
});

test("unaskedPick: the model may not narrow a headline dimension to a member the query never names", () => {
  nextId = 2200;
  const c = cube("34100158", "Housing starts by type of dwelling", [geo(),
    dim(2, "Type of dwelling", "category", [member("Total units", { roles: ["total"] }), member("Single-detached"), member("Apartment")]),
    dim(3, "Market", "category", [member("All markets", { roles: ["total"] }), member("Rental"), member("Homeowner")])]);
  const ctx = ctxFor("housing starts");
  const base = heuristicSelect(c, ctx);
  const [, single, apt] = c.dimensions[1].members;
  assert.match(unaskedPick(c, ctx, base, 2, [single.id]) ?? "", /unasked pick Type of dwelling=Single-detached/);
  assert.equal(unaskedPick(c, ctxFor("apartment housing starts"), heuristicSelect(c, ctxFor("apartment housing starts")), 2, [apt.id]), null);
  assert.equal(unaskedPick(c, ctx, base, 2, [c.dimensions[1].members[0].id]), null); // the total is always fine
  assert.equal(unaskedPick(c, ctx, base, 1, [c.dimensions[0].members[1].id]), null); // geography is the place logic's job
});

// ---------------------------------------------------------------- U2E: verifier checks

function view(series: { name: string; unit?: string; fam: string; geo?: string; dims?: [number, string][]; end?: string | null; pid?: string }[], title = "T"): ViewResult {
  return { title, subtitle: "", series: series.map((s) => ({
    hidden: false, name: s.name, unit: s.unit ?? "", unit_family: s.fam, pid: s.pid ?? "1", layer: 0,
    coordinate: [[1, s.geo ?? "Canada"] as [number, string], ...(s.dims ?? [])].map(([d, l]) => ({ dimension_id: d, dimension: String(d), member_ids: [1], label: l })),
    points: s.end === null ? [["2020-01-01", "2020-01-01", null]] : [["2020-01-01", "2020-01-01", 1], [s.end ?? "2026-06-01", s.end ?? "2026-06-01", 2]],
  })) } as unknown as ViewResult;
}
const fresh = floorFor({ census: false, historical: false });
const gaz0 = new Gazetteer(new Map());

test("verifier: time spent is never read as dollars; dollars asked on a count chart is a hard fail", () => {
  const c = cube("45100014", "Time use: average time spent on activities", [geo(), dim(2, "Activity", "category", [member("Housework")])], { unit_families: ["time"] });
  const timeQ = "how much time do people spend on housework";
  assert.deepEqual(verifyView(view([{ name: "Housework", unit: "Minutes", fam: "time" }]), c, heuristicIntent(timeQ, gaz0), timeQ, fresh), []);
  const moneyQ = "household spending on food";
  const iss = verifyView(view([{ name: "Food", unit: "Number", fam: "count" }]), c, heuristicIntent(moneyQ, gaz0), moneyQ, fresh);
  assert.ok(iss.some((x) => x.check === "unit" && x.hard), JSON.stringify(iss));
  assert.deepEqual(verifyView(view([{ name: "Food", unit: "Dollars", fam: "currency" }]), c, heuristicIntent(moneyQ, gaz0), moneyQ, fresh), []);
});

test("verifier: a growth transform over a series that is already a percent change is a hard fail (double transform)", () => {
  const c = cube("36100104", "Gross domestic product, expenditure-based", [geo(), dim(2, "Prices", "category", [member("Chained dollars")])]);
  const q = "gdp growth year over year";
  const intent = { ...heuristicIntent(q, gaz0), transform: "pct_change_yoy" as const };
  const twice = verifyView(view([{ name: "Percentage change, quarterly", unit: "Percent", fam: "percent" }]), c, intent, q, fresh);
  assert.ok(twice.some((x) => x.check === "transform" && x.hard), JSON.stringify(twice));
  assert.deepEqual(verifyView(view([{ name: "Gross domestic product at market prices", unit: "Dollars", fam: "currency" }]), c, intent, q, fresh)
    .filter((x) => x.check === "transform"), []);
});

test("verifier: each compared side needs its own plotted series with data", () => {
  const c = cube("14100064", "Employee wages by industry", [geo(), dim(3, "Sex", "category", [member("Men+"), member("Women+")])], { unit_families: ["currency"] });
  const q = "wages men vs women";
  const intent = heuristicIntent(q, gaz0);
  assert.ok(intent.compare && intent.compare.length === 2, JSON.stringify(intent.compare));
  const both = view([{ name: "Men+", fam: "currency", dims: [[3, "Men+"]] }, { name: "Women+", fam: "currency", dims: [[3, "Women+"]] }]);
  assert.deepEqual(verifyView(both, c, intent, q, fresh).filter((x) => x.check === "comparison"), []);
  const one = view([{ name: "Men+", fam: "currency", dims: [[3, "Men+"]] }]);
  assert.ok(verifyView(one, c, intent, q, fresh).some((x) => x.check === "comparison" && x.hard));
  const empty = view([{ name: "Men+", fam: "currency", dims: [[3, "Men+"]] }, { name: "Women+", fam: "currency", dims: [[3, "Women+"]], end: null }]);
  assert.ok(verifyView(empty, c, intent, q, fresh).some((x) => x.check === "comparison" && x.hard && /no data/.test(x.text)));
});

// ---------------------------------------------------------------- U2E: declines always offer verified alternatives

test("engine: one model call answers; clarify and refuse return need_more with 3-5 verified alternatives; out of scope has none", async () => {
  const { all, fresh: freshCube } = engineFixture();
  const b = memBackend(all, (pid) => (pid === "32100001" || pid === "32100247" ? "2017-01-01" : "2026-06-01"));
  const idOf = (user: string, title: string) => [...user.matchAll(/c(\d+): ([^\n]*)/g)].find((m) => m[2].includes(title))?.[1];
  const ok = await withModel((body) => bindAnswer({ pid: `c${idOf(body.messages[1].content, "Milk production and utilization")}` }),
    () => searchPlan(b, "dairy farm milk production"));
  assert.equal(ok.status, "ok", ok.reason);
  assert.equal(ok.spec!.layers[0].pid, freshCube.pid);
  assert.equal(ok.usage.calls.length, 1);
  assert.equal(ok.usage.calls[0].label, "pick_and_bind");
  for (const action of ["clarify", "refuse"]) {
    const r = await withModel(() => bindAnswer({ action, reason: "no exact table" }), () => searchPlan(b, "dairy farm milk production"));
    assert.equal(r.status, "need_more", `${action}: ${r.reason}`);
    assert.ok(r.alternatives.length >= 3 && r.alternatives.length <= 5, `${action}: ${r.alternatives.length}`);
    const pids = r.alternatives.map((a) => a.spec.layers[0].pid);
    assert.equal(new Set(pids).size, pids.length);
    assert.ok(!pids.includes("32100001") && !pids.includes("32100247"), "stale tables are never offered");
    assert.ok(r.alternatives.every((a) => a.label.length > 0));
    assert.equal(r.usage.calls.length, 1);
  }
  const out = await withModel(() => { throw new Error("no model call for out-of-scope queries"); }, () => searchPlan(b, "why did milk production go up"));
  assert.equal(out.status, "no_match");
  assert.equal(out.alternatives.length, 0);
});

// ---------------------------------------------------------------- U2E: member-level auto-acronyms (tools/search_build/acronyms.py)

const python = spawnSync("python3", ["--version"]).status === 0;
test("acronym builder: member labels give acronyms (npr, ulc); title acronyms win; stopwords and real words never trigger", { skip: !python }, () => {
  const dir = mkdtempSync(join(tmpdir(), "acr-"));
  const titles = ["Consumer Price Index, monthly", "Farm Input Price Index, quarterly", "Labour Force Survey estimates by age",
    "Population estimates, quarterly", "Labour productivity and related measures", "Demographic estimates by age and sex", "Hours worked by industry"];
  writeFileSync(join(dir, "cards.jsonl"), titles.map((t, i) => JSON.stringify({ pid: String(10000000 + i), title: t, survey: i === 2 ? "Labour Force Survey" : "" })).join("\n"));
  const rows: string[] = [];
  titles.forEach((_, i) => {
    const pid = String(10000000 + i);
    for (const label of ["Non-permanent residents", "Unit labour cost", "Average grain elevator", "Holocaust related studies", "Other non-permanent residents"])
      rows.push([pid, "2", String(rows.length + 1), label, "", "", "0", "0", "0", "count", "", "2026-01-01", "1"].join("\t"));
  });
  writeFileSync(join(dir, "coords.tsv"), rows.join("\n") + "\n");
  const script = new URL("../../tools/search_build/acronyms.py", import.meta.url).pathname;
  const r = spawnSync("python3", ["-I", "-B", script, "--cards", join(dir, "cards.jsonl"), "--coords", join(dir, "coords.tsv"), "--out", join(dir, "acr.json")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const acr = JSON.parse(readFileSync(join(dir, "acr.json"), "utf8")) as Record<string, { expansion: string; source?: string }>;
  assert.match(acr.npr?.expansion ?? "", /non.permanent residents/i);
  assert.equal(acr.npr.source, "member");
  assert.match(acr.ulc?.expansion ?? "", /unit labour cost/i);
  assert.match(acr.cpi?.expansion ?? "", /consumer price index/i);
  assert.match(acr.fipi?.expansion ?? "", /farm input price index/i);
  assert.match(acr.lfs?.expansion ?? "", /labour force survey/i);
  assert.equal(acr.age, undefined); // a real catalog word
  assert.equal(acr.hrs, undefined); // an everyday abbreviation
  assert.equal(acr.onpr, undefined); // starts with a filler word
});

// ---------------------------------------------------------------- U3: a time is never a compared side

test("\"compared to a year ago\" is a time comparison: no compared sides, a one-year change, no time words in the topic", () => {
  for (const side of ["a year ago", "last year", "5 years ago", "three months ago", "the same month last year", "2019", "before the pandemic"])
    assert.ok(timeOnlySide(side), side);
  for (const side of ["hydro", "wind electricity generation", "new vehicle sales", "Ontario"]) assert.ok(!timeOnlySide(side), side);
  assert.equal(categorySides(["new vehicle sales", "a year ago"]), null);
  assert.deepEqual(categorySides(["hydro", "wind"]), ["hydro", "wind"]);
  const i = heuristicIntent("are new vehicle sales up compared to a year ago", gaz0);
  assert.equal(i.compare, null);
  assert.equal(i.is_comparison, false);
  assert.equal(i.transform, "pct_change_yoy");
  assert.deepEqual(i.time, { preset: "2Y" });
  assert.ok(!/year|ago/.test(i.search_phrases[0]), i.search_phrases[0]);
  assert.equal(heuristicIntent("rent in toronto vs last year", gaz0).compare, null);
  assert.equal(parseTransform("rent vs last year"), "pct_change_yoy");
  assert.deepEqual(parseTime("population compared to 5 years ago").time, { preset: "5Y" }); // exactly the compared span
  assert.deepEqual(heuristicIntent("hydro vs wind electricity generation", gaz0).compare, ["hydro", "wind electricity generation"]);
});

test("engine: \"a year ago\" does not fan out members calls; a real unpaired comparison stops at the members call cap", async () => {
  const { all } = engineFixture();
  const b = memBackend(all, (pid) => (pid === "32100001" || pid === "32100247" ? "2017-01-01" : "2026-06-01"));
  const idOf = (user: string, title: string) => [...user.matchAll(/c(\d+): ([^\n]*)/g)].find((m) => m[2].includes(title))?.[1];
  const answer = (body: { messages: { content: string }[] }) => /^c\d+: /m.test(body.messages[1].content)
    ? bindAnswer({ pid: `c${idOf(body.messages[1].content, "Milk production and utilization")}` }) : { picks: [], series_dim: null };
  const ago = await withModel(answer, () => searchPlan(b, "is dairy farm milk production up compared to a year ago"));
  const members = (r: typeof ago) => r.usage.calls.filter((c) => c.label === "members").length;
  assert.equal(members(ago), 0, JSON.stringify(ago.steps));
  assert.ok(!ago.steps.some((s) => /compare unpaired|compared side/.test(s.answer)), JSON.stringify(ago.steps));
  // Every candidate misses "cheese": each is "compare unpaired", but members calls stop at the cap (first call + 1 retry).
  const dairy = [0, 1, 2, 3, 4, 5].map((i) => cube(`3210090${i}`, `Dairy milk production table ${i}`, [geo(),
    dim(2, "Product", "category", [member("Milk production, total", { roles: ["total"] }), member("Butter")])]));
  const b2 = memBackend(dairy, () => "2026-06-01");
  const pick0 = (body: { messages: { content: string }[] }) => /^c\d+: /m.test(body.messages[1].content)
    ? bindAnswer({ pid: `c${idOf(body.messages[1].content, "table 0")}` }) : { picks: [], series_dim: null };
  const vs = await withModel(pick0, () => searchPlan(b2, "dairy farm milk production vs cheese"));
  assert.ok(members(vs) <= MEMBERS_CALLS(), `${members(vs)} members calls`);
  assert.ok(vs.steps.some((s) => s.question === "members_cap"), JSON.stringify(vs.steps));
});

// ---------------------------------------------------------------- review fixes (9dfe99d): errors, parsing, verifier, env

test("provider errors: steps and reasons carry fixed codes only, never the upstream body", async () => {
  const leak = "Incorrect API key provided: sk-SECRET-1234; account acme-corp";
  const saved = { ...process.env };
  const realFetch = globalThis.fetch;
  Object.assign(process.env, { CEREBRAS_API_KEY: "test-key", STATCAN_BIND_MODEL: "cerebras:gpt-oss-120b", STATCAN_INTENT_MODEL: "cerebras:gpt-oss-120b",
    STATCAN_MEMBERS_MODEL: "cerebras:gpt-oss-120b", STATCAN_PICKER_MODEL: "cerebras:gpt-oss-120b" });
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: { message: leak } }), { status: 401 })) as typeof fetch;
  try {
    const { all } = engineFixture();
    const r = await searchPlan(memBackend(all, () => "2026-06-01"), "dairy farm milk production");
    const text = JSON.stringify(r);
    assert.doesNotMatch(text, /SECRET|Incorrect API key|acme/);
    assert.ok(r.steps.some((s) => /_error$/.test(s.question) && s.answer === "upstream_http_401"), JSON.stringify(r.steps.map((s) => [s.question, s.answer])));
    assert.equal(conceptsLoaded(), false, "a full search v2 plan never reads concepts.csv");
    await assert.rejects(chatJson({ model: "cerebras:gpt-oss-120b", system: "s", user: "u", schemaName: "x", schema: {} }),
      (e: unknown) => e instanceof LlmError && e.message === "upstream_http_401" && !String(e.stack).includes("SECRET"));
  } finally {
    globalThis.fetch = realFetch;
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
  // Network failures map to codes too; the raw message ("getaddrinfo ... host") is dropped.
  assert.equal(llmErrorCode(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })), "upstream_timeout");
  assert.equal(llmErrorCode(new TypeError("fetch failed: getaddrinfo ENOTFOUND internal.example")), "upstream_error");
  assert.equal(llmErrorCode(new LlmError("upstream_http_503")), "upstream_http_503");
});

test("parsing: 'compared to / vs a year ago' is a year-over-year change, not a two-sided comparison", () => {
  for (const q of ["CPI compared to 1 year ago", "CPI vs 1 year ago", "rent compared to a year ago in Ontario", "unemployment vs last year in BC"]) {
    assert.equal(parseTransform(q), "pct_change_yoy", q);
    const i = heuristicIntent(q, gaz0);
    assert.equal(i.compare, null, `${q}: ${JSON.stringify(i.compare)}`);
    assert.equal(i.is_comparison, false, q);
    assert.equal(i.transform, "pct_change_yoy", q);
  }
  assert.ok(timeOnlySide("a year ago in Ontario") && timeOnlySide("last year in BC") && !timeOnlySide("Ontario"));
  // Real two-sided comparisons still parse as such.
  assert.deepEqual(heuristicIntent("food vs shelter prices", gaz0).compare?.length, 2);
});

test("verifier: a time-spent ask rejects a dollars chart; spending over time still accepts dollars", () => {
  const c = cube("45100014", "Time use and spending", [geo(), dim(2, "Activity", "category", [member("Housework")])], { unit_families: ["currency", "time"] });
  assert.ok(timeSpentAsk("how much time do people spend on housework") && timeSpentAsk("hours spent commuting"));
  assert.ok(!timeSpentAsk("household spending on food over time") && !timeSpentAsk("full-time employment"));
  const timeQ = "how much time do people spend on housework";
  const iss = verifyView(view([{ name: "Housework", unit: "Dollars", fam: "currency" }]), c, heuristicIntent(timeQ, gaz0), timeQ, fresh);
  assert.ok(iss.some((x) => x.check === "unit" && x.hard && /time spent/.test(x.text)), JSON.stringify(iss));
  const moneyQ = "household spending on food over time";
  assert.deepEqual(verifyView(view([{ name: "Food", unit: "Dollars", fam: "currency" }]), c, heuristicIntent(moneyQ, gaz0), moneyQ, fresh)
    .filter((x) => x.check === "unit"), []);
});

// ---------------------------------------------------------------- review round 2: time comparisons and duration units

test("time comparison: 'compared to five years ago' is a 5-year window change on bars; 'vs last month' is the previous period", () => {
  for (const q of ["population compared to five years ago", "jobs vs 5 years ago", "rent compared with the same month five years ago"]) {
    assert.equal(parseTransform(q), "pct_change_window", q);
    assert.deepEqual(parseTime(q).time, { preset: "5Y" }, q);
    const i = heuristicIntent(q, gaz0);
    assert.equal(i.transform, "pct_change_window", q);
    assert.equal(i.compare, null, q);
  }
  assert.deepEqual(parseTime("gdp compared to a decade ago").time, { preset: "10Y" });
  assert.deepEqual(parseTime("gdp compared to 7 years ago", 2026).time, { ago: 84 });
  for (const q of ["cpi compared to last month", "cpi vs last month", "rent vs the previous month", "sales compared to a month ago", "gdp vs last quarter"]) {
    assert.equal(parseTransform(q), "pct_change_period", q);
    assert.equal(heuristicIntent(q, gaz0).compare, null, q);
  }
  assert.deepEqual(comparedSpan("cpi vs last month"), { months: 1, phrase: "vs last month", period: true });
  // N months ago (N >= 2) is a window, not the previous period and not a calendar-year start. It is kept relative
  // (`ago`) and resolved against the chosen table's latest period; see the period_max test below.
  for (const [q, ago] of [["cpi compared to two months ago", 2], ["rent compared to six months ago", 6],
    ["jobs vs 18 months ago", 18], ["sales compared to two quarters ago", 6]] as const) {
    assert.equal(parseTransform(q), "pct_change_window", q);
    assert.deepEqual(parseTime(q, 2026).time, { ago }, q);
  }
  assert.equal(comparedSpan("retail data from last month"), null); // names a period, not a comparison
  assert.equal(parseTransform("rent compared to a year ago"), "pct_change_yoy");
  const i = heuristicIntent("wages compared to five years ago", gaz0);
  const spec = buildSpec(wageCube(), heuristicSelect(wageCube(), ctxFor("wages")), i);
  assert.equal(spec.transform, "pct_change_window");
  assert.equal(spec.chart.type, "bar"); // view.ts rejects a window change on a line chart
  assert.equal(spec.time.preset, "5Y");
});

test("time comparison: 'N months ago' counts back from the table's latest period, not the wall clock", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-15T12:00:00Z") }); // the calendar runs ahead of the data
  const two = heuristicIntent("cpi compared to two months ago", gaz0);
  assert.deepEqual(two.time, { ago: 2 });
  const oct = cube("18100004", "Consumer Price Index, monthly", [geo()], { unit_families: ["index"], period_max: "2026-10-01" });
  const spec = buildSpec(oct, heuristicSelect(oct, ctxFor("cpi")), two);
  assert.deepEqual(spec.time, { from: "2026-08" }, "Aug 2026 -> Oct 2026, two published months; not Oct -> Oct");
  assert.equal(spec.transform, "pct_change_window");
  assert.equal(spec.chart.type, "bar");
  const six = heuristicIntent("rent compared to six months ago", gaz0);
  assert.deepEqual(buildSpec({ ...oct, period_max: "2026-03-01" }, heuristicSelect(oct, ctxFor("rent")), six).time, { from: "2025-09" }, "crosses a year");
  const q2 = heuristicIntent("sales compared to two quarters ago", gaz0);
  assert.deepEqual(buildSpec({ ...oct, frequency: "Quarterly", period_max: "2026-07-01" }, heuristicSelect(oct, ctxFor("sales")), q2).time, { from: "2026-01" });
  assert.deepEqual(buildSpec({ ...oct, period_max: null }, heuristicSelect(oct, ctxFor("cpi")), two).time, { from: "2026-10" }, "no period_max: the clock");
  // Production metadata: period_max is the END of the last period; the window counts back from that period's start.
  const qEnd = { ...oct, frequency: "Quarterly", period_max: "2026-09-30" };
  assert.deepEqual(buildSpec(qEnd, heuristicSelect(qEnd, ctxFor("sales")), q2).time, { from: "2026-01" }, "Q3 ends 2026-09-30: Q1 (2026-01-01) -> Q3");
  for (const [frequency, period_max, start] of [["Quarterly", "2026-09-30", "2026-07"], ["Annual", "2025-12-31", "2025-01"],
    ["Annual (fiscal year)", "2025-03-31", "2024-04"], ["Semi-annual", "2026-06-30", "2026-01"], ["Monthly", "2026-10-31", "2026-10"],
    ["Every 2 years", "2025-12-31", "2025-01"], ["Every 5 years", "2021-12-31", "2021-01"], ["Daily", "2026-10-15", "2026-10"], ["Quarterly", "2026-07-01", "2026-07"],
    ["Occasional", "2026-03-31", "2026-03"]] as const)
    assert.equal(latestPeriodStart({ frequency, period_max }), start, `${frequency} ${period_max}`);
  // A YYYY observation is one calendar year even in an "every 2 years" table: three years back from 2025 is 2022, not 2021.
  const biennial = { ...oct, frequency: "Every 2 years", period_max: "2025-12-31" };
  const three = heuristicIntent("volunteering compared to three years ago", gaz0);
  assert.deepEqual(three.time, { ago: 36 });
  assert.deepEqual(buildSpec(biennial, heuristicSelect(biennial, ctxFor("volunteering")), three).time, { from: "2022-01" });
  const oneYearEnd = { ...oct, frequency: "Monthly", period_max: "2026-10-31" };
  assert.deepEqual(buildSpec(oneYearEnd, heuristicSelect(oneYearEnd, ctxFor("cpi")), two).time, { from: "2026-08" });
  // Two tables: the later latest period anchors the window.
  const sep = { ...oct, pid: "18100006", period_max: "2026-09-01" };
  assert.deepEqual(buildSpec(sep, heuristicSelect(sep, ctxFor("cpi")), two, [{ cube: oct, sel: heuristicSelect(oct, ctxFor("cpi")) }]).time, { from: "2026-08" });
});

test("verifier: a change over a window with only one published period fails", () => {
  const c = cube("18100004", "Consumer Price Index, annual", [geo()], { unit_families: ["index"], frequency: "Annual" });
  const q = "cpi compared to six months ago";
  const intent = heuristicIntent(q, gaz0);
  const at = (from: string | null, to: string | null) => {
    const v = view([{ name: "Canada", unit: "Percent", fam: "percent" }]);
    return { ...v, spec: { ...v.spec, transform: "pct_change_window" }, period: { from, to } } as ViewResult;
  };
  assert.ok(verifyView(at("2025-01-01", "2025-01-01"), c, intent, q, fresh).some((x) => x.check === "transform" && x.hard && /one published period/.test(x.text)));
  assert.ok(verifyView(at(null, null), c, intent, q, fresh).some((x) => x.check === "transform" && x.hard));
  assert.deepEqual(verifyView(at("2026-04-01", "2026-10-01"), c, intent, q, fresh).filter((x) => /one published period/.test(x.text)), []);
});

test("time comparison: 'food vs shelter compared to a year ago' keeps both sides and a one-year change", () => {
  for (const q of ["food vs shelter compared to a year ago", "food vs shelter vs last year", "food versus shelter compared to a year ago in Ontario"]) {
    const i = heuristicIntent(q, gaz0);
    assert.deepEqual(i.compare?.map((x) => x.replace(/ in ontario$/, "")), ["food", "shelter"], `${q}: ${JSON.stringify(i.compare)}`);
    assert.equal(i.is_comparison, true, q);
    assert.equal(i.transform, "pct_change_yoy", q);
  }
  const m = heuristicIntent("food vs shelter compared to last month", gaz0);
  assert.deepEqual(m.compare, ["food", "shelter"]);
  assert.equal(m.transform, "pct_change_period");
});

test("verifier: a time-spent or duration ask rejects count, persons, number and dollar series; a time unit passes", () => {
  const c = cube("45100014", "Time use", [geo(), dim(2, "Activity", "category", [member("Housework")])], { unit_families: ["count", "time"] });
  const timeQ = "how much time do people spend on housework";
  const intent = heuristicIntent(timeQ, gaz0);
  const unitIssues = (v: ViewResult, q = timeQ) => verifyView(v, c, intent, q, fresh).filter((x) => x.check === "unit");
  for (const [unit, fam] of [["Persons", "count"], ["Number", "count"], ["Number of participants", "count"], ["Dollars", "currency"], ["Dollars per year", "currency"]]) {
    const iss = unitIssues(view([{ name: "Housework", unit, fam }]));
    assert.ok(iss.some((x) => x.hard && /time spent asked/.test(x.text)), `${unit}: ${JSON.stringify(iss)}`);
  }
  assert.ok(unitIssues(view([{ name: "Commute", unit: "Persons", fam: "count" }]), "how long is the commute").some((x) => x.hard));
  assert.deepEqual(unitIssues(view([{ name: "Housework", unit: "Hours", fam: "time" }])), []);
  assert.deepEqual(unitIssues(view([{ name: "Housework", unit: "Average minutes per day", fam: "other" }])), []);
  assert.deepEqual(unitIssues(view([{ name: "Housework", unit: "Hours", fam: "time" }, { name: "Participants", unit: "Persons", fam: "count" }])), []);
  // Every explicit duration ask needs a time unit: a person count or dollars fail, hours pass.
  for (const q of ["average duration of housework", "duration of commute to work", "minutes of housework per day", "hours worked per week",
    "how many hours do people work"]) {
    const qi = heuristicIntent(q, gaz0);
    for (const [unit, fam] of [["Persons", "count"], ["Number", "count"], ["Dollars", "currency"]]) {
      const iss = verifyView(view([{ name: "Housework", unit, fam }]), c, qi, q, fresh).filter((x) => x.check === "unit");
      assert.ok(iss.some((x) => x.hard && /time spent asked/.test(x.text)), `${q} / ${unit}: ${JSON.stringify(iss)}`);
    }
    assert.deepEqual(verifyView(view([{ name: "Housework", unit: "Hours", fam: "time" }]), c, qi, q, fresh).filter((x) => x.check === "unit"), [], q);
  }
  // A count of people (or a threshold band) is not a duration ask.
  for (const q of ["number of people working 40 hours or more", "how many workers have long commutes in minutes",
    "Number of people who spend 40 hours or more on housework", "how many people spend time on housework"]) {
    assert.deepEqual(verifyView(view([{ name: "Workers", unit: "Persons", fam: "count" }]), c, heuristicIntent(q, gaz0), q, fresh)
      .filter((x) => x.check === "unit" && /time spent/.test(x.text)), [], q);
  }
  // A share of time is fine when the user asked for a share.
  const shareQ = "percentage of time spent on housework";
  assert.deepEqual(verifyView(view([{ name: "Housework", unit: "Percent", fam: "percent" }]), c, heuristicIntent(shareQ, gaz0), shareQ, fresh)
    .filter((x) => x.check === "unit" && /time spent/.test(x.text)), []);
});

test("verifier: 'Food vs Shelter' needs a distinct plotted series per side", () => {
  const c = cube("18100004", "Consumer Price Index, monthly", [geo(), dim(2, "Products", "category", [member("Food"), member("Shelter"), member("All-items")])],
    { unit_families: ["index"] });
  const q = "Food vs Shelter";
  const intent = heuristicIntent(q, gaz0);
  assert.equal(intent.compare?.length, 2, JSON.stringify(intent.compare));
  const good = view([{ name: "Food", fam: "index", dims: [[2, "Food"]] }, { name: "Shelter", fam: "index", dims: [[2, "Shelter"]] }]);
  assert.deepEqual(verifyView(good, c, intent, q, fresh).filter((x) => x.check === "comparison"), []);
  const unrelated = view([{ name: "All-items", fam: "index", dims: [[2, "All-items"]] }, { name: "Gasoline", fam: "index", dims: [[2, "Gasoline"]] }]);
  assert.ok(verifyView(unrelated, c, intent, q, fresh).some((x) => x.check === "comparison" && x.hard), "neither side plotted");
  const shared = view([{ name: "Food and shelter", fam: "index", dims: [[2, "Food and shelter"]] }, { name: "All-items", fam: "index", dims: [[2, "All-items"]] }]);
  assert.ok(verifyView(shared, c, intent, q, fresh).some((x) => x.check === "comparison" && x.hard), "both sides on one series");
});

test("env: a non-numeric STATCAN_MEMBERS_CALLS falls back to 2", () => {
  const saved = process.env.STATCAN_MEMBERS_CALLS;
  try {
    for (const bad of ["abc", "", " ", "2x", "-1", "1.5", "NaN"]) { process.env.STATCAN_MEMBERS_CALLS = bad; assert.equal(MEMBERS_CALLS(), 2, JSON.stringify(bad)); }
    process.env.STATCAN_MEMBERS_CALLS = " 3 ";
    assert.equal(MEMBERS_CALLS(), 3);
    process.env.STATCAN_MEMBERS_CALLS = "0";
    assert.equal(MEMBERS_CALLS(), 0);
    assert.equal(intEnv("STATCAN_NO_SUCH_VAR_FOR_TEST", 7), 7);
  } finally {
    if (saved === undefined) delete process.env.STATCAN_MEMBERS_CALLS; else process.env.STATCAN_MEMBERS_CALLS = saved;
  }
});

// ---------------------------------------------------------------- live fixes: "cost of living" is the CPI; no off-topic lone answer

test("\"cost of living\" asks for the CPI: broad, no statistic, never dollars; a place keeps it on the CPI", () => {
  for (const q of ["cost of living", "Cost of Living", "living costs", "living expenses", "cost-of-living"]) {
    const i = heuristicIntent(q, gaz0);
    assert.match(i.topic, /consumer price index/, q);
    assert.equal(i.requested_statistic, null, q);
    assert.equal(i.is_broad, true, q);
    assert.equal(askedFamily(q, i), "index", q);
  }
  const g = Gazetteer.fromTables(["18100004", "18100005", "18100006"].map((pid) =>
    doc(cube(pid, "Consumer Price Index, monthly", [dim(1, "Geography", "geography", [member("Canada"), member("Ontario"), member("Toronto, Ontario")])]))));
  const t = heuristicIntent("cost of living in toronto", g);
  assert.deepEqual(t.places, ["Toronto"]);
  assert.match(t.topic, /consumer price index/);
  assert.equal(t.requested_statistic, null);
  assert.equal(t.is_broad, false); // a place is never the broad headline
  assert.equal(askedFamily("cost of living in toronto", t), "index");
  // A plain dollar ask is unchanged.
  assert.equal(askedFamily("average rent in toronto", heuristicIntent("average rent in toronto", g)), "currency");
});

test("verifier: a CPI chart for \"cost of living\" is not a dollars-asked failure", () => {
  const c = cube("18100004", "Consumer Price Index, monthly", [geo(), dim(2, "Products and product groups", "category", [member("All-items")])], { unit_families: ["index"] });
  for (const q of ["cost of living", "cost of living in ontario", "living costs"]) {
    const iss = verifyView(view([{ name: "All-items", unit: "2002=100", fam: "index" }]), c, heuristicIntent(q, gaz0), q, fresh);
    assert.deepEqual(iss.filter((x) => x.check === "unit"), [], `${q}: ${JSON.stringify(iss)}`);
  }
  const q = "how much does rent cost";
  assert.ok(verifyView(view([{ name: "Rent", unit: "Number", fam: "count" }]), c, heuristicIntent(q, gaz0), q, fresh).some((x) => x.check === "unit" && x.hard));
});

test("topicRelevant: a table must share a content word with the query or its topic", () => {
  const cpi = doc(cube("18100004", "Consumer Price Index, monthly", [geo()]));
  const tuition = doc(cube("37100045", "Canadian and international tuition fees by level of study", [geo()]));
  const i = heuristicIntent("cost of living", gaz0);
  assert.equal(topicRelevant(cpi, "cost of living", i), true);
  assert.equal(topicRelevant(tuition, "cost of living", i), false);
  assert.equal(topicRelevant(undefined, "cost of living", i), false);
  assert.equal(topicRelevant(tuition, "tuition fees", heuristicIntent("tuition fees", gaz0)), true);
});

test("engine: a lone verified alternative is shown only when it is top 3 and on topic; else need_more", async () => {
  const run = async (lonePid: string, loneTitle: string, members: string[]) => {
    nextId = 3000;
    const milk = cube("32100113", "Milk production and utilization", [geo(), dim(2, "Dairy distribution", "measure", [member("Milk production, total", { roles: ["total"] })])]);
    const lone = cube(lonePid, loneTitle, [geo(), dim(2, "Category", "category", members.map((m, k) => member(m, k ? {} : { roles: ["total"] })))]);
    const b = memBackend([milk, lone], (pid) => (pid === milk.pid ? "2015-01-01" : "2026-06-01"));
    const idOf = (user: string, title: string) => [...user.matchAll(/c(\d+): ([^\n]*)/g)].find((m) => m[2].includes(title))?.[1];
    return withModel((body) => bindAnswer({ pid: `c${idOf(body.messages[1].content, "Milk production and utilization")}` }),
      () => searchPlan(b, "dairy farm milk production"));
  };
  const off = await run("37100045", "Canadian and international tuition fees by level of study", ["Total, all levels", "Dairy farm milk production programs"]);
  assert.equal(off.status, "need_more", JSON.stringify(off.steps.map((s) => `${s.question}: ${s.answer}`)));
  assert.ok(off.steps.some((s) => s.question === "alternatives" && /not shown as the answer.*off topic/.test(s.answer)), JSON.stringify(off.steps));
  assert.deepEqual(off.alternatives.map((a) => a.spec.layers[0].pid), ["37100045"]);
  const on = await run("32100114", "Dairy farm milk production by province", ["Milk production, total", "Cream"]);
  assert.equal(on.status, "ok", on.reason);
  assert.equal(on.spec!.layers[0].pid, "32100114");
});

test("topicRelevant: acronym expansions and topic synonyms count (NHPI, jobs); off-topic tables still fail", () => {
  const nhpi = doc(cube("18100205", "New housing price index, monthly", [geo()]));
  const lfs = doc(cube("14100287", "Labour force characteristics by province, monthly, seasonally adjusted", [geo()]));
  const tuition = doc(cube("37100045", "Canadian and international tuition fees by level of study", [geo()]));
  // The phrases and hints carry the expansion; the query word itself is not in either title.
  const n = { ...heuristicIntent("nhpi", gaz0), search_phrases: ["nhpi new housing price index"] };
  assert.equal(topicRelevant(nhpi, "nhpi", n), true);
  assert.equal(topicRelevant(tuition, "nhpi", n), false);
  const j = { ...heuristicIntent("jobs", gaz0), search_phrases: ["jobs", "jobs employment labour force"], member_hints: ["employment labour force"] };
  assert.equal(topicRelevant(lfs, "jobs", j), true);
  assert.equal(topicRelevant(tuition, "jobs", j), false);
  assert.equal(topicRelevant(tuition, "cost of living", heuristicIntent("cost of living", gaz0)), false);
});

test("an explicit dollar qualifier keeps a cost-of-living query in dollars (no CPI rewrite)", () => {
  for (const q of ["living expenses in dollars", "cost of living in dollars", "cost of living $", "living costs, dollar amounts"]) {
    const i = heuristicIntent(q, gaz0);
    assert.doesNotMatch(i.topic, /consumer price index/, q);
    assert.equal(askedFamily(q, i), "currency", q);
  }
  const c = cube("18100004", "Consumer Price Index, monthly", [geo(), dim(2, "Products and product groups", "category", [member("All-items")])], { unit_families: ["index"] });
  // Every explicit qualifier ("dollars", "CAD", "$") gives the same answer in askedFamily and in the verifier.
  for (const q of ["living expenses in dollars", "living expenses in CAD", "living expenses in $"]) {
    const i = heuristicIntent(q, gaz0);
    assert.equal(askedFamily(q, i), "currency", q);
    const iss = verifyView(view([{ name: "All-items", unit: "2002=100", fam: "index" }]), c, i, q, fresh);
    assert.ok(iss.some((x) => x.check === "unit" && x.hard), `${q}: a CPI index chart does not answer a dollars ask: ${JSON.stringify(iss)}`);
  }
  // The override is scoped to living-cost phrases: a bare "CAD" (an acronym) or a dollar threshold in a share is not a dollars ask.
  const pop = cube("17100005", "Population estimates on July 1, by age and gender", [geo()], { unit_families: ["count"] });
  for (const q of ["CAD population", "cad population"]) {
    const i = heuristicIntent(q, gaz0);
    assert.notEqual(askedFamily(q, i), "currency", q);
    const iss = verifyView(view([{ name: "Persons", unit: "Persons", fam: "count" }]), pop, i, q, fresh);
    assert.deepEqual(iss.filter((x) => x.check === "unit"), [], `${q}: a Persons count chart is accepted: ${JSON.stringify(iss)}`);
  }
  const share = "share of households earning over $100,000";
  assert.equal(askedFamily(share, heuristicIntent(share, gaz0)), null, "a share with a dollar threshold is a rate/share ask, not currency");
});

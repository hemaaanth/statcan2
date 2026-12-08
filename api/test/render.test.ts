// render.js parts() for the angle switcher (ok), the need_more angle picker, and the no_match refusal. Synthetic
// plans and one synthetic view, so no build mount is needed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeSpec, parts, planAngles } from "../public/render.js";
import { checkSearchArtifacts } from "../src/search/artifacts.ts";
import type { PlanResult, ViewResult, ViewSpec } from "../src/spec.ts";

const spec = (pid: string, type = "line"): ViewSpec => ({ v: 1, layers: [{ pid, dims: { "1": { use: "fixed", members: { eq: 1 } } } }],
  time: { preset: "10Y" }, transform: "level", chart: { type } } as unknown as ViewSpec);

function fakeView(s: ViewSpec, title: string): ViewResult {
  const pid = s.layers[0].pid;
  return {
    build_id: "v0", normalized_build_id: "n8", spec: s, title, subtitle: "Canada", gap_note: null,
    gap_parts: { unpublished: null, time: null }, index_note: null, x: { kind: "time" },
    axes: [{ unit: "Index", scale: "units", unit_family: "index" }],
    series: [{ key: "L0:1=1", layer: 0, pid, name: "Canada", coordinate: [{ dimension_id: 1, dimension: "Geography", member_ids: [1], label: "Canada" }],
      kind: "observed", group_method: null, group_members: [], vectors: ["v1"], unit: "Index", scale: "units", unit_family: "index", axis: 0,
      color: 0, hidden: false, points: [{ ref_date: "2025-01-01", value: 100 }, { ref_date: "2026-01-01", value: 103 }], gaps: [],
      published: { first: "2025-01-01", last: "2026-01-01" } } as unknown as ViewResult["series"][number]],
    period: { from: "2025-01-01", to: "2026-01-01" }, notes: [], group_notes: [],
    sources: [{ pid, table_number: `${pid.slice(0, 2)}-${pid.slice(2, 4)}-${pid.slice(4)}-01`, title: "Consumer Price Index, monthly", citation: "c", url: "u", marks: [] }],
    warnings: [], links: { self: "http://x/api/v1/view?s=a", parquet: "http://x/p", csv: "http://x/c", png: "http://x/i", page: "http://x/?s=a" },
  } as unknown as ViewResult;
}

const plan = (p: Partial<PlanResult>): PlanResult => ({ status: "ok", q: "inflation", alternatives: [], steps: [], planner: "openai", ms: 1,
  build_id: "v0", normalized_build_id: "n8", ...p });

const alts = [
  { label: "Consumer Price Index, monthly — Shelter", spec: spec("18100004") },
  { label: "Raw materials price index — Total (discontinued)", spec: spec("18100268") },
  { label: "Industrial product price index — Total", spec: spec("18100265") },
];

test("ok with alternatives: angle bar under the sub line, the main chart active (ink, aria-current), links keep q", () => {
  const main = spec("18100006");
  const view = fakeView(main, "Consumer Price Index, all-items");
  const p = parts({ q: "inflation", plan: plan({ spec: main, alternatives: alts, view }), spec: main, view, error: null });
  assert.equal(p.status, "ok");
  assert.match(p.head, /<nav class="angles"/);
  assert.ok(p.head.indexOf('class="sub"') < p.head.indexOf('class="angles"'), "bar sits under the sub line");
  assert.doesNotMatch(p.head, /class="alts"/, "the old Also line is gone");
  const cells = [...p.head.matchAll(/<a class="angle" href="([^"]+)" data-angle-idx="(\d)" title="[^"]*"( aria-current="true")?>([^<]*)</g)];
  assert.equal(cells.length, 4);
  assert.deepEqual(cells.map((c) => c[2]), ["0", "1", "2", "3"]);
  assert.equal(cells[0][3], ' aria-current="true"');
  assert.equal(cells[0][4], "Consumer Price Index, all-items");
  assert.ok(cells.slice(1).every((c) => !c[3]), "only one active angle");
  const href = new URL(cells[2][1].replaceAll("&amp;", "&"), "http://x");
  assert.equal(href.searchParams.get("q"), "inflation");
  assert.equal(decodeSpec(href.searchParams.get("s")!).layers[0].pid, "18100268");
});

test("ok after switching: the clicked angle is active, every other angle stays (at most 4 others)", () => {
  const main = spec("18100006");
  const many = [...alts, { label: "Fourth", spec: spec("18100001") }, { label: "Fifth", spec: spec("18100002") }];
  const angles = planAngles(plan({ spec: main, alternatives: many }), fakeView(main, "CPI all-items"))!;
  assert.equal(angles.items.length, 6);
  angles.active = 2;
  const view = fakeView(many[1].spec, "Raw materials price index");
  const p = parts({ q: "inflation", plan: null, spec: view.spec, view, error: null, angles });
  const idx = [...p.head.matchAll(/data-angle-idx="(\d)"[^>]*?( aria-current="true")?>/g)].map((m) => [m[1], Boolean(m[2])]);
  assert.deepEqual(idx, [["2", true], ["0", false], ["1", false], ["3", false], ["4", false]], "active first, then 4 others");
  assert.match(p.head, /title="CPI all-items"/, "the main answer keeps its title as label");
  // No alternatives: no bar.
  const solo = fakeView(main, "CPI");
  assert.doesNotMatch(parts({ q: "cpi", plan: plan({ spec: main, view: solo }), spec: main, view: solo, error: null }).head, /class="angles"/);
});

test("need_more with angles: a picker of linked angles; without angles: the Continue typing fragment", () => {
  const p = parts({ q: "economy", plan: plan({ status: "need_more", q: "economy", alternatives: alts,
    reason: "This could mean several different tables. Verified views that come close are listed below." }), spec: null, view: null, error: null });
  assert.equal(p.status, "need_more");
  assert.match(p.blank, /Pick an angle for “economy”/);
  assert.match(p.blank, /<p class="blank-reason">This could mean several different tables\./);
  const rows = [...p.blank.matchAll(/<li><a href="[^"]+" data-angle-idx="(\d)" title="[^"]*"><span class="angle-title">([^<]*)<\/span><span class="angle-hint">([^<]*)<\/span>/g)];
  assert.deepEqual(rows.map((r) => r[1]), ["0", "1", "2"]);
  assert.equal(rows[0][2], "Consumer Price Index, monthly");
  assert.equal(rows[0][3], "18-10-0004-01 · Shelter");
  assert.equal(rows[1][3], "18-10-0268-01 · Total (discontinued)", "scope hint kept");
  assert.equal(p.head, "");
  assert.doesNotMatch(p.blank, /Continue typing/);
  assert.equal(planAngles(plan({ status: "need_more", alternatives: alts }))!.active, -1);
  const lower = parts({ q: "milk", plan: plan({ status: "need_more", q: "milk", alternatives: alts, reason: "no series gives this." }), spec: null, view: null, error: null });
  assert.match(lower.blank, /<p class="blank-reason">No series gives this\.<\/p>/, "the reason starts with a capital");

  const frag = parts({ q: "the", plan: plan({ status: "need_more", q: "the" }), spec: null, view: null, error: null });
  assert.equal(frag.blank, `<p class="blank-msg">Continue typing</p>`);
  const why = parts({ q: "rent", plan: plan({ status: "need_more", q: "rent", reason: "Continue typing: name a place." }), spec: null, view: null, error: null });
  assert.match(why.blank, /Continue typing<\/p><p class="blank-reason">name a place\.<\/p>/);
  assert.doesNotMatch(why.blank, /angle/);
});

test("need_more angle picked: the chart shows with the bar, the picked angle active", () => {
  const angles = planAngles(plan({ status: "need_more", q: "economy", alternatives: alts }))!;
  angles.active = 0;
  const view = fakeView(alts[0].spec, "Shelter");
  const p = parts({ q: "economy", plan: plan({ status: "need_more", q: "economy", alternatives: alts }), spec: view.spec, view, error: null, angles });
  assert.equal(p.status, "ok");
  assert.match(p.head, /data-angle-idx="0" title="[^"]*" aria-current="true"/);
  assert.equal([...p.head.matchAll(/data-angle-idx=/g)].length, 3);
});

test("no_match refusal: the message and the reason, no picker, no bar", () => {
  const p = parts({ q: "US unemployment rate", plan: plan({ status: "no_match", q: "US unemployment rate",
    reason: "Statistics Canada does not publish United States data. No related table has a verified view for this request." }),
    spec: null, view: null, error: null });
  assert.equal(p.status, "no_match");
  assert.match(p.blank, /Sorry, nothing found/);
  assert.match(p.blank, /does not publish United States data/);
  assert.doesNotMatch(p.blank, /Pick an angle|data-angle-idx/);
  assert.equal(p.head, "");
});

test("search artifacts: present files are logged with the generation, a missing one is dropped from the env", () => {
  const logs: string[] = [];
  const env: NodeJS.ProcessEnv = { STATCAN_ENRICH: new URL(import.meta.url).pathname, STATCAN_VECTOR_INDEX: "/search/current/missing.f16" };
  const st = checkSearchArtifacts(env, (m) => logs.push(m));
  assert.ok(st.find((a) => a.env === "STATCAN_ENRICH")!.bytes! > 0);
  assert.equal(env.STATCAN_VECTOR_INDEX, undefined, "missing path falls back to the bundled vectors");
  assert.match(logs[0], /^search build \S+: cards /);
  assert.match(logs[1], /^warning: search vectors not found at \/search\/current\/missing\.f16/);
});

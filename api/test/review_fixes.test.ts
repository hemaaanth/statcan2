// Review fixes on the search build files: artifact checks and generation pinning, loader fallbacks, the update.py lock
// and completeness gate, and search v2's independence from concepts.csv. Synthetic files in a temp dir; no build mount.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { acronymEntryOk, artifactProblem, checkSearchArtifacts } from "../src/search/artifacts.ts";
import { coordRowOk } from "../src/search/artifacts.ts";
import { CardBuilder, getCardBuilder } from "../src/search/card.ts";
import { cleanCard, enrichDocs, loadCards } from "../src/search/enrich.ts";
import type { TableDoc } from "../src/search/backend.ts";
import { getMemberIndex } from "../src/search/memindex.ts";
import { acronym, acronymTopic, autoAcronyms, queryAcronyms, resetAutoAcronyms } from "../src/search/intent.ts";
import { sideTokens } from "../src/search/members.ts";
import { encodeVectorIndex, VectorIndex } from "../src/search/vectors.ts";

const VEC = "table-vectors-enriched-bge-small.f16";
const coordRow = (pid: string, mem = 1) => [pid, "2", String(mem), `Member ${mem}`, `Member ${mem}`, "Product", "0", "0", "0"].join("\t");

/** One complete generation (the files update.py publishes) for `pids`. */
function writeGen(dir: string, pids: string[], tag = "a") {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "enriched_tables.jsonl"), pids.map((pid) => JSON.stringify({ pid, title: `Table ${pid} ${tag}` })).join("\n") + "\n");
  writeFileSync(join(dir, "cards_base.jsonl"), pids.map((pid) => JSON.stringify({ pid })).join("\n") + "\n");
  writeFileSync(join(dir, "aliases.jsonl"), pids.map((pid) => JSON.stringify({ pid, aliases: [] })).join("\n") + "\n");
  writeFileSync(join(dir, "coord_index.tsv"), pids.map((pid) => coordRow(pid)).join("\n") + "\n");
  writeFileSync(join(dir, "acronyms.json"), JSON.stringify({ cpi: { expansion: "consumer price index" } }));
  writeFileSync(join(dir, VEC), encodeVectorIndex({ model: "m", revision: "r", dim: 2, count: pids.length, pids },
    pids.map(() => new Float32Array([1, 0]))));
}

const envFor = (dir: string): NodeJS.ProcessEnv => ({ STATCAN_ENRICH: join(dir, "enriched_tables.jsonl"), STATCAN_MEMBER_INDEX: join(dir, "coord_index.tsv"),
  STATCAN_VECTOR_INDEX: join(dir, VEC) });

test("artifacts: paths through `current` are pinned to one generation; a later swap does not move them", () => {
  const live = realpathSync(mkdtempSync(join(tmpdir(), "live-")));
  writeGen(join(live, "gen_a"), ["10100001", "10100002"], "a");
  writeGen(join(live, "gen_b"), ["10100001", "10100002"], "b");
  symlinkSync("gen_a", join(live, "current"));
  const env = envFor(join(live, "current"));
  const logs: string[] = [];
  const st = checkSearchArtifacts(env, (m) => logs.push(m));
  assert.ok(st.every((a) => !a.missing), JSON.stringify(st));
  for (const k of ["STATCAN_ENRICH", "STATCAN_MEMBER_INDEX", "STATCAN_VECTOR_INDEX", "STATCAN_ACRONYMS"]) assert.ok(env[k]!.startsWith(join(live, "gen_a") + "/"), `${k}=${env[k]}`);
  assert.equal(env.STATCAN_ACRONYMS, join(live, "gen_a", "acronyms.json"), "the implicit acronyms file is pinned with the cards");
  assert.match(logs[0], /^search build gen_a: cards /);
  assert.equal(logs.length, 1, logs.join("\n"));
  // update.py swaps `current` to gen_b: every loader still reads gen_a.
  symlinkSync("gen_b", join(live, ".cur"));
  renameSync(join(live, ".cur"), join(live, "current"));
  assert.match(readFileSync(env.STATCAN_ENRICH!, "utf8"), / a"/);
  assert.equal(loadCards(env.STATCAN_ENRICH!).get("10100001")!.title, "Table 10100001 a");
});

test("artifacts: a directory, an empty file, bad JSONL, a short TSV row and a bad vector header are each dropped, with a warning", () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "bad-")));
  mkdirSync(join(d, "dir.tsv"));
  writeFileSync(join(d, "empty.json"), "");
  writeFileSync(join(d, "bad.jsonl"), "{not json\n");
  writeFileSync(join(d, "nopid.jsonl"), JSON.stringify({ title: "x" }) + "\n");
  writeFileSync(join(d, "short.tsv"), "10100001\t2\t3\n");
  writeFileSync(join(d, "bad.f16"), "XXXX\0\0\0\0");
  writeFileSync(join(d, "arr.json"), "[1,2]");
  assert.equal(artifactProblem("STATCAN_MEMBER_INDEX", join(d, "dir.tsv")), "not a regular file");
  assert.equal(artifactProblem("STATCAN_ACRONYMS", join(d, "empty.json")), "empty");
  assert.equal(artifactProblem("STATCAN_ACRONYMS", join(d, "arr.json")), "not a JSON object");
  assert.equal(artifactProblem("STATCAN_ENRICH", join(d, "bad.jsonl")), "does not parse");
  assert.equal(artifactProblem("STATCAN_ENRICH", join(d, "nopid.jsonl")), "first row has no pid");
  assert.equal(artifactProblem("STATCAN_MEMBER_INDEX", join(d, "short.tsv")), "first row is not a coord index row");
  assert.equal(artifactProblem("STATCAN_VECTOR_INDEX", join(d, "bad.f16")), "not a vector index");
  assert.equal(artifactProblem("STATCAN_VECTOR_INDEX", join(d, "missing.f16")), "not found");
  const env: NodeJS.ProcessEnv = { STATCAN_ENRICH: join(d, "bad.jsonl"), STATCAN_MEMBER_INDEX: join(d, "dir.tsv"), STATCAN_ACRONYMS: join(d, "empty.json"),
    STATCAN_VECTOR_INDEX: join(d, "bad.f16"), STATCAN_CARD_COORDS: join(d, "short.tsv") };
  const logs: string[] = [];
  const st = checkSearchArtifacts(env, (m) => logs.push(m));
  assert.deepEqual(Object.keys(env).filter((k) => k.startsWith("STATCAN_")), [], "every bad path leaves the env, so the engine falls back");
  assert.equal(st.filter((a) => a.missing).length, 5);
  assert.equal(logs.filter((l) => /^warning: search .* falling back/.test(l)).length, 5, logs.join("\n"));
  assert.ok(logs.some((l) => l.includes("(STATCAN_MEMBER_INDEX): not a regular file")));
});

test("loaders: a bad cards file gives an empty map, bad lines are skipped, a bad coord index gives no index; none throw", () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "load-")));
  const logs: string[] = [];
  assert.equal(loadCards(d, (m) => logs.push(m)).size, 0, "a directory");
  assert.match(logs[0], /not readable \(EISDIR\); using raw catalog titles/);
  writeFileSync(join(d, "mixed.jsonl"), [JSON.stringify({ pid: "1" }), "{broken", JSON.stringify({ nopid: 1 }), JSON.stringify({ pid: "2" })].join("\n"));
  const m = loadCards(join(d, "mixed.jsonl"), (x) => logs.push(x));
  assert.deepEqual([...m.keys()], ["1", "2"]);
  assert.match(logs[1], /2 malformed line\(s\) skipped, 2 kept/);

  const saved = { ...process.env };
  const warn = console.warn;
  const warned: string[] = [];
  console.warn = (x: string) => warned.push(x);
  try {
    process.env.STATCAN_MEMBER_INDEX = d; // a directory
    assert.equal(getMemberIndex([]), undefined);
    assert.match(warned[0], /coord index .* not loaded \(EISDIR\); falling back/);
    writeFileSync(join(d, "rows.tsv"), ["short\trow", coordRow("10100001", 7), ""].join("\n"));
    process.env.STATCAN_MEMBER_INDEX = join(d, "rows.tsv");
    assert.ok(getMemberIndex([]), "short rows are skipped, the index loads");
    process.env.STATCAN_ENRICH = join(d, "mixed.jsonl");
    process.env.STATCAN_CARD_COORDS = join(d, "missing.tsv");
    assert.equal(getCardBuilder(), undefined, "missing coord file: no card builder, no throw");
    assert.ok(warned.some((w) => /card builder files not loaded \(ENOENT\)/.test(w)));
  } finally {
    console.warn = warn;
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test("cards: wrong-typed list fields are coerced, so a string `aliases` never throws on .join; the artifact check names it", () => {
  assert.deepEqual(cleanCard({ pid: "1", aliases: "cpi", not_for: [null, 3, "rent"], unit_families: { a: 1 }, geo_levels: "Canada", tier: 4 }),
    { pid: "1", aliases: [], not_for: ["rent"], unit_families: [], geo_levels: [], dimensions: [], top_members: [] });
  assert.equal(cleanCard({ pid: 7 }), undefined, "a number pid is not a pid");
  assert.equal(cleanCard(["1"]), undefined);
  const d = realpathSync(mkdtempSync(join(tmpdir(), "cards-")));
  const rows = [{ pid: "10100001", title: "T1", aliases: "consumer prices", not_for: "x", unit_families: "index", geo_levels: 5 },
    { pid: "10100002", title: "T2", aliases: ["shelter", null, 9] }];
  writeFileSync(join(d, "e.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  writeFileSync(join(d, "c.tsv"), coordRow("10100001") + "\n" + coordRow("10100002") + "\n");
  const m = loadCards(join(d, "e.jsonl"));
  assert.deepEqual(m.get("10100001")!.aliases, []);
  assert.deepEqual(m.get("10100002")!.aliases, ["shelter"]);
  const cb = new CardBuilder(join(d, "e.jsonl"), join(d, "c.tsv"));
  try {
    assert.match(cb.card("10100001", "prices"), /Aliases: none/);
    assert.match(cb.card("10100002", "prices"), /shelter/);
  } finally { cb.close(); }
  const saved = process.env.STATCAN_ENRICH;
  process.env.STATCAN_ENRICH = join(d, "e.jsonl");
  try {
    const docs = enrichDocs([{ pid: "10100001" }, { pid: "10100002" }] as TableDoc[]);
    assert.deepEqual(docs.map((x) => x.search_aliases), ["", "shelter"]);
    assert.deepEqual(docs[0].not_for, []);
  } finally { if (saved === undefined) delete process.env.STATCAN_ENRICH; else process.env.STATCAN_ENRICH = saved; }
  assert.equal(artifactProblem("STATCAN_ENRICH", join(d, "e.jsonl")), "first row has malformed aliases, not_for, unit_families, geo_levels");
  writeFileSync(join(d, "ok.jsonl"), JSON.stringify({ pid: "1", aliases: ["a"], not_for: [] }) + "\n");
  assert.equal(artifactProblem("STATCAN_ENRICH", join(d, "ok.jsonl")), undefined);
});

test("artifacts: files from two generations are not mixed; the odd one out is dropped and the cards' acronyms replace it", () => {
  const live = realpathSync(mkdtempSync(join(tmpdir(), "mixed-")));
  writeGen(join(live, "gen_a"), ["10100001"], "a");
  writeGen(join(live, "gen_b"), ["10100001"], "b");
  const env: NodeJS.ProcessEnv = { STATCAN_ENRICH: join(live, "gen_a", "enriched_tables.jsonl"), STATCAN_MEMBER_INDEX: join(live, "gen_a", "coord_index.tsv"),
    STATCAN_VECTOR_INDEX: join(live, "gen_b", VEC), STATCAN_ACRONYMS: join(live, "gen_b", "acronyms.json") };
  const logs: string[] = [];
  const st = checkSearchArtifacts(env, (m) => logs.push(m));
  assert.equal(env.STATCAN_VECTOR_INDEX, undefined, "the gen_b vectors leave the env (bundled fallback)");
  assert.equal(env.STATCAN_ACRONYMS, join(live, "gen_a", "acronyms.json"), "gen_a's acronyms replace gen_b's");
  assert.equal(env.STATCAN_MEMBER_INDEX, join(live, "gen_a", "coord_index.tsv"));
  assert.equal(st.find((a) => a.env === "STATCAN_VECTOR_INDEX")!.problem, "from another generation");
  assert.match(logs[0], /^search build gen_a: /, "only one generation is reported as loaded");
  assert.ok(!logs.some((l) => /expected one generation/.test(l)), logs.join("\n"));
  assert.equal(logs.filter((l) => l.includes(`is from ${join(live, "gen_b")}, not ${join(live, "gen_a")}; dropped (one generation only)`)).length, 2, logs.join("\n"));
  // Cards in gen_b and the coord index in gen_a: the cards set the generation.
  const env2: NodeJS.ProcessEnv = { STATCAN_ENRICH: join(live, "gen_b", "enriched_tables.jsonl"), STATCAN_MEMBER_INDEX: join(live, "gen_a", "coord_index.tsv") };
  checkSearchArtifacts(env2, () => {});
  assert.equal(env2.STATCAN_MEMBER_INDEX, undefined);
  assert.equal(env2.STATCAN_ENRICH, join(live, "gen_b", "enriched_tables.jsonl"));
  // Two different directories that are both named gen_a are two generations, not one.
  const other = realpathSync(mkdtempSync(join(tmpdir(), "mixed2-")));
  writeGen(join(other, "gen_a"), ["10100001"], "other");
  const env3: NodeJS.ProcessEnv = { STATCAN_ENRICH: join(live, "gen_a", "enriched_tables.jsonl"), STATCAN_MEMBER_INDEX: join(other, "gen_a", "coord_index.tsv"),
    STATCAN_VECTOR_INDEX: join(other, "gen_a", VEC) };
  const logs3: string[] = [];
  checkSearchArtifacts(env3, (m) => logs3.push(m));
  assert.equal(env3.STATCAN_MEMBER_INDEX, undefined, logs3.join("\n"));
  assert.equal(env3.STATCAN_VECTOR_INDEX, undefined);
  assert.equal(env3.STATCAN_ENRICH, join(live, "gen_a", "enriched_tables.jsonl"));
  assert.equal(logs3.filter((l) => l.includes(`is from ${join(other, "gen_a")}, not ${join(live, "gen_a")}; dropped`)).length, 2, logs3.join("\n"));
});

test("coord rows: dim_id and member_id must be integers and the label non-empty", () => {
  const row = (dim: string, mem: string, label: string) => ["10100001", dim, mem, label, label, "Product", "0", "0", "0"];
  assert.equal(coordRowOk(row("2", "17", "Canada")), true);
  assert.equal(coordRowOk(row("x", "17", "Canada")), false);
  assert.equal(coordRowOk(row("2", "1.5", "Canada")), false);
  assert.equal(coordRowOk(row("2", "", "Canada")), false);
  assert.equal(coordRowOk(row("2", "17", "  ")), false);
  assert.equal(coordRowOk(row("2", "17", "Canada").slice(0, 8)), false);
  const d = realpathSync(mkdtempSync(join(tmpdir(), "coord-")));
  writeFileSync(join(d, "c.tsv"), row("2", "x", "Canada").join("\t") + "\n");
  assert.equal(artifactProblem("STATCAN_MEMBER_INDEX", join(d, "c.tsv")), "first row is not a coord index row");
});

// ---------------------------------------------------------------- gzip search files and the bundled data/ref build

/** Run `fn` with console.warn captured and process.env restored afterwards. */
function withEnv(fn: (warned: string[]) => void) {
  const saved = { ...process.env };
  const warn = console.warn;
  const warned: string[] = [];
  console.warn = (x: string) => warned.push(x);
  try { fn(warned); } finally {
    console.warn = warn;
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

test("gzip: .gz cards, coord index, acronyms and vectors pass the check and load like the plain files", () => {
  const live = realpathSync(mkdtempSync(join(tmpdir(), "gz-")));
  const g = join(live, "gen_a");
  writeGen(g, ["10100001", "10100002"]);
  writeFileSync(join(g, "coord_index.tsv"), [coordRow("10100001", 1), coordRow("10100001", 2), coordRow("10100002", 5)].join("\n") + "\n");
  const gz = (name: string) => { writeFileSync(join(g, name + ".gz"), gzipSync(readFileSync(join(g, name)), { level: 9 })); return join(g, name + ".gz"); };
  const cards = gz("enriched_tables.jsonl"), coords = gz("coord_index.tsv"), acr = gz("acronyms.json"), vec = gz(VEC);
  for (const [k, p] of [["STATCAN_ENRICH", cards], ["STATCAN_MEMBER_INDEX", coords], ["STATCAN_ACRONYMS", acr], ["STATCAN_VECTOR_INDEX", vec]])
    assert.equal(artifactProblem(k, p), undefined, `${k} ${p}`);
  const env: NodeJS.ProcessEnv = { STATCAN_ENRICH: cards, STATCAN_MEMBER_INDEX: coords, STATCAN_ACRONYMS: acr, STATCAN_VECTOR_INDEX: vec };
  const logs: string[] = [];
  const st = checkSearchArtifacts(env, (m) => logs.push(m));
  assert.ok(st.every((a) => !a.missing), JSON.stringify(st));
  assert.match(logs[0], /^search build gen_a: cards \S+ MB gz, coord index \S+ MB gz, acronyms \S+ MB gz, vectors \S+ MB gz \(\S+ MB\) from /);
  assert.equal(logs.length, 1, logs.join("\n"));
  assert.deepEqual(loadCards(cards), loadCards(join(g, "enriched_tables.jsonl")));
  assert.equal(VectorIndex.load(vec)!.header.count, 2);
  const plain = new CardBuilder(join(g, "enriched_tables.jsonl"), join(g, "coord_index.tsv"));
  const zipped = new CardBuilder(cards, coords);
  try {
    assert.equal(zipped.coords("10100001").length, 2);
    for (const pid of ["10100001", "10100002"]) assert.deepEqual(zipped.coords(pid), plain.coords(pid), pid);
  } finally { plain.close(); zipped.close(); }
  withEnv(() => {
    process.env.STATCAN_MEMBER_INDEX = coords;
    assert.ok(getMemberIndex([]), "the member index loads from a .gz coord index");
  });
});

test("gzip: a truncated, corrupt or fake .gz is dropped by the check and every loader falls back; nothing throws", () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "badgz-")));
  const good = gzipSync(Buffer.from([JSON.stringify({ pid: "10100001" }), JSON.stringify({ pid: "10100002" })].join("\n") + "\n"));
  const coords = gzipSync(Buffer.from(coordRow("10100001") + "\n"));
  writeFileSync(join(d, "cards.jsonl.gz"), good.subarray(0, good.length - 6)); // truncated: no CRC and length trailer
  const flipped = Buffer.from(coords); flipped[flipped.length - 6] ^= 0xff; // CRC mismatch
  writeFileSync(join(d, "coords.tsv.gz"), flipped);
  writeFileSync(join(d, "acronyms.json.gz"), "{\"cpi\": {}}"); // a .gz name without gzip content
  writeFileSync(join(d, "vectors.f16.gz"), Buffer.from([0x1f, 0x8b, 8, 0, 0, 0]));
  writeFileSync(join(d, "empty.tsv.gz"), gzipSync(Buffer.alloc(0)));
  assert.equal(artifactProblem("STATCAN_ENRICH", join(d, "cards.jsonl.gz")), "not a valid gzip file");
  assert.equal(artifactProblem("STATCAN_MEMBER_INDEX", join(d, "coords.tsv.gz")), "not a valid gzip file");
  assert.equal(artifactProblem("STATCAN_ACRONYMS", join(d, "acronyms.json.gz")), "not a valid gzip file");
  assert.equal(artifactProblem("STATCAN_VECTOR_INDEX", join(d, "vectors.f16.gz")), "not a valid gzip file");
  assert.equal(artifactProblem("STATCAN_MEMBER_INDEX", join(d, "empty.tsv.gz")), "empty");
  const env: NodeJS.ProcessEnv = { STATCAN_ENRICH: join(d, "cards.jsonl.gz"), STATCAN_MEMBER_INDEX: join(d, "coords.tsv.gz"),
    STATCAN_ACRONYMS: join(d, "acronyms.json.gz"), STATCAN_VECTOR_INDEX: join(d, "vectors.f16.gz") };
  const logs: string[] = [];
  assert.doesNotThrow(() => checkSearchArtifacts(env, (m) => logs.push(m)));
  assert.deepEqual(Object.keys(env), [], "every corrupt file leaves the env, so the engine falls back");
  assert.equal(logs.filter((l) => /: not a valid gzip file; falling back/.test(l)).length, 4, logs.join("\n"));
  // The loaders themselves catch a corrupt .gz too (a file that goes bad after the start check).
  const cl: string[] = [];
  assert.equal(loadCards(join(d, "cards.jsonl.gz"), (m) => cl.push(m)).size, 0);
  assert.match(cl[0], /not readable \(\w+\); using raw catalog titles/);
  withEnv((warned) => {
    process.env.STATCAN_MEMBER_INDEX = join(d, "coords.tsv.gz");
    assert.equal(getMemberIndex([]), undefined, "a corrupt .gz coord index: members come from the table metadata");
    assert.match(warned[0], /coord index .* not loaded \(\w+\); falling back/);
  });
  // These throw to their callers, which catch: catalog.loadVectors (bundled vectors) and getCardBuilder (no card builder).
  assert.throws(() => VectorIndex.load(join(d, "vectors.f16.gz")));
  assert.throws(() => new CardBuilder(join(d, "cards.jsonl.gz")));
});

test("acronyms: an entry without a non-empty string expansion fails the check and is skipped by the loader; nothing throws", () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "acr-")));
  for (const e of [{ expansion: 7 }, { expansion: "" }, { expansion: "  " }, {}, null, "consumer price index", [], { expansion: ["x"] }])
    assert.equal(acronymEntryOk(e), false, JSON.stringify(e));
  assert.equal(acronymEntryOk({ expansion: "consumer price index", n: 3 }), true);
  const bad = join(d, "acronyms.json");
  writeFileSync(bad, JSON.stringify({ xyz: { expansion: 7 } }));
  const badGz = join(d, "acronyms.json.gz");
  writeFileSync(badGz, gzipSync(Buffer.from(JSON.stringify({ zzq: { expansion: "zeta quotient" }, xyz: { expansion: 7 } }))));
  for (const p of [bad, badGz]) assert.match(artifactProblem("STATCAN_ACRONYMS", p) ?? "", /^malformed entries \(no string expansion\): xyz$/, p);
  const env: NodeJS.ProcessEnv = { STATCAN_ACRONYMS: bad };
  const logs: string[] = [];
  checkSearchArtifacts(env, (m) => logs.push(m));
  assert.equal(env.STATCAN_ACRONYMS, undefined, "the bad file leaves the env: hand acronyms only");
  assert.match(logs.join("\n"), /acronyms at .* malformed entries \(no string expansion\): xyz; falling back/);
  // A loader that is pointed at the file anyway (no start check) keeps the good entries and skips the bad one.
  withEnv(() => {
    for (const p of [bad, badGz]) {
      process.env.STATCAN_ACRONYMS = p;
      resetAutoAcronyms();
      assert.doesNotThrow(() => autoAcronyms());
      assert.equal(autoAcronyms().has("xyz"), false, p);
      assert.equal(acronym("xyz"), undefined);
      assert.doesNotThrow(() => acronymTopic("xyz rate in ontario", "rate"));
      assert.doesNotThrow(() => sideTokens("xyz rate"));
      assert.deepEqual(queryAcronyms("xyz rate"), []);
    }
    assert.equal(acronym("zzq"), "zeta quotient", "good entries in the same file still load");
  });
  resetAutoAcronyms();
});

test("bundled data/ref: the four search files come from one generation, pass the check and load", { skip: !existsSync(new URL("../../data/ref/search-cards.jsonl.gz", import.meta.url)) }, () => {
  const ref = fileURLToPath(new URL("../../data/ref/", import.meta.url));
  // The Dockerfile env points at these files, so the image needs no /search mount.
  const docker = readFileSync(new URL("../../Dockerfile", import.meta.url), "utf8");
  // Git keeps the cards and coord index gzipped; the Dockerfile's ref stage gunzips them and the env names the plain files.
  const gunzipped = docker.match(/^RUN gunzip (.+)$/m)?.[1].split(/\s+/).map((p) => p.replace(/^\/ref\//, "")) ?? [];
  assert.deepEqual(gunzipped, ["search-cards.jsonl.gz", "search-coords.tsv.gz"]);
  const env: NodeJS.ProcessEnv = {};
  for (const k of ["STATCAN_ENRICH", "STATCAN_MEMBER_INDEX", "STATCAN_ACRONYMS", "STATCAN_VECTOR_INDEX"]) {
    const m = docker.match(new RegExp(`${k}=/app/data/ref/(\\S+)`));
    assert.ok(m, `Dockerfile sets ${k} to a data/ref file`);
    assert.ok(!m[1].endsWith(".gz"), `${k}: the image holds the plain file`);
    env[k] = join(ref, gunzipped.includes(m[1] + ".gz") ? m[1] + ".gz" : m[1]);
    assert.ok(existsSync(env[k]!), env[k]);
  }
  const logs: string[] = [];
  const st = checkSearchArtifacts(env, (m) => logs.push(m));
  assert.ok(st.filter((a) => a.path).every((a) => !a.missing), JSON.stringify(st));
  assert.match(logs[0], /^search build ref: cards \S+ MB gz, coord index \S+ MB gz, acronyms \S+ MB, vectors \S+ MB \(\S+ MB\) from \S+\/data\/ref$/);
  assert.equal(logs.length, 1, logs.join("\n"));
  const cards = loadCards(env.STATCAN_ENRICH!);
  const vec = VectorIndex.load(env.STATCAN_VECTOR_INDEX!)!;
  assert.ok(cards.size > 8000, `cards ${cards.size}`);
  assert.equal(vec.header.dim, 384);
  assert.deepEqual(vec.header.pids.filter((p) => !cards.has(p)), [], "every vector pid has a card (one generation)");
  assert.ok(Object.keys(JSON.parse(readFileSync(env.STATCAN_ACRONYMS!, "utf8"))).length > 100);
  const cb = new CardBuilder(env.STATCAN_ENRICH!, env.STATCAN_MEMBER_INDEX!);
  try {
    const withCoords = vec.header.pids.filter((p) => cb.coords(p).length).length;
    assert.ok(withCoords / vec.header.count > 0.95, `coords for ${withCoords} of ${vec.header.count} tables`);
  } finally { cb.close(); }
  withEnv(() => {
    process.env.STATCAN_MEMBER_INDEX = env.STATCAN_MEMBER_INDEX;
    assert.ok(getMemberIndex([]), "the member index loads from the bundled coord index");
  });
});

// ---------------------------------------------------------------- update.py: lock and completeness gate

const TOOLS = fileURLToPath(new URL("../../tools/search_build/", import.meta.url));
const python = spawnSync("python3", ["-c", "import fcntl"]).status === 0;
const py = (code: string, args: string[] = []) => spawnSync("python3", ["-I", "-B", "-c", `import sys; sys.path.insert(0, ${JSON.stringify(TOOLS)})\n${code}`, ...args],
  { encoding: "utf8", timeout: 60_000 });

test("update.py: a second writer cannot take the live lock; it exits non-zero and `current` is untouched", { skip: !python }, () => {
  const live = realpathSync(mkdtempSync(join(tmpdir(), "live-")));
  writeGen(join(live, "gen_old"), ["10100001"]);
  symlinkSync("gen_old", join(live, "current"));
  const r = py(`
import subprocess, update
lock = update.lock_live(sys.argv[1], 0)
p = subprocess.run([sys.executable, "-I", "-B", sys.argv[2], "--catalog", "/nonexistent.duckdb", "--live", sys.argv[1], "--lock-timeout", "0"], capture_output=True, text=True)
print(p.returncode); print(p.stderr.strip().splitlines()[-1])
lock.close()
p = subprocess.run([sys.executable, "-I", "-B", "-c", "import sys; sys.path.insert(0, sys.argv[1]); import update; update.lock_live(sys.argv[2], 0).close(); print('free')", sys.argv[3], sys.argv[1]], capture_output=True, text=True)
print(p.stdout.strip())
`, [live, join(TOOLS, "update.py"), TOOLS]);
  assert.equal(r.status, 0, r.stderr);
  const [code, msg, after] = r.stdout.trim().split("\n");
  assert.notEqual(code, "0", "the second writer fails");
  assert.match(msg, /another update holds .*\.update\.lock; not started/);
  assert.equal(after, "free", "the lock is released when its holder closes it");
  assert.equal(realpathSync(join(live, "current")), join(live, "gen_old"));
  assert.deepEqual(readdirSync(live).filter((x) => x.startsWith("gen_")), ["gen_old"], "no half-built generation is left");
});

test("update.py: the completeness gate passes a full generation and fails empty, malformed, short or low-coverage ones", { skip: !python }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gate-")));
  const pids = ["10100001", "10100002", "10100003"];
  const cases: Record<string, (dir: string) => void> = {
    good: () => {},
    empty_acronyms: (g) => writeFileSync(join(g, "acronyms.json"), ""),
    bad_jsonl: (g) => writeFileSync(join(g, "aliases.jsonl"), "{broken\n"),
    dir_coords: (g) => { renameSync(join(g, "coord_index.tsv"), join(g, "x")); mkdirSync(join(g, "coord_index.tsv")); },
    short_coords: (g) => writeFileSync(join(g, "coord_index.tsv"), pids.map((p) => `${p}\t1\t2`).join("\n") + "\n"),
    low_coverage: (g) => writeFileSync(join(g, "coord_index.tsv"), coordRow(pids[0]) + "\n"),
    missing_cards: (g) => writeFileSync(join(g, "enriched_tables.jsonl"), JSON.stringify({ pid: pids[0] }) + "\n"),
    text_dim_id: (g) => writeFileSync(join(g, "coord_index.tsv"), pids.map((p) => coordRow(p)).join("\n") + "\n" + coordRow(pids[0]).replace("\t2\t", "\tx\t") + "\n"),
    fraction_member_id: (g) => writeFileSync(join(g, "coord_index.tsv"), pids.map((p) => coordRow(p)).join("\n") + "\n" + coordRow(pids[1]).replace("\t1\t", "\t1.5\t") + "\n"),
    empty_label: (g) => writeFileSync(join(g, "coord_index.tsv"), pids.map((p) => coordRow(p)).join("\n") + "\n" + coordRow(pids[2]).replace("\tMember 1\t", "\t \t") + "\n"),
    truncated_vectors: (g) => writeFileSync(join(g, VEC), readFileSync(join(g, VEC)).subarray(0, -2)),
  };
  for (const [name, spoil] of Object.entries(cases)) { writeGen(join(root, name), pids); spoil(join(root, name)); }
  const r = py(`
import json, update
pids = ${JSON.stringify(pids)}
out = {}
for name in ${JSON.stringify(Object.keys(cases))}:
    ok, rep = update.check_generation(sys.argv[1] + "/" + name, pids, pids)
    out[name] = [ok, rep["problems"]]
ok, rep = update.check_generation(sys.argv[1] + "/good", pids, pids, retired=[pids[0]])
out["retired"] = [ok, rep["problems"]]
print(json.dumps(out))
`, [root]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout) as Record<string, [boolean, string[]]>;
  assert.deepEqual(out.good, [true, []]);
  for (const name of Object.keys(cases).filter((n) => n !== "good")) assert.equal(out[name][0], false, `${name}: ${JSON.stringify(out[name])}`);
  assert.match(out.low_coverage[1].join(";"), /coord coverage 0\.333 is below 0\.95/);
  assert.match(out.retired[1].join(";"), /retired tables are still present/);
  assert.match(out.empty_acronyms[1].join(";"), /acronyms\.json: missing, empty or not a regular file/);
  for (const name of ["text_dim_id", "fraction_member_id", "empty_label"])
    assert.match(out[name][1].join(";"), /coord_index\.tsv: line 4 needs a pid, integer dim_id and member_id, and a label/, name);
});

// ---------------------------------------------------------------- concepts.csv: legacy planner only

test("concepts.csv: search v2 never reads it; the legacy planner loads it lazily", async () => {
  const { conceptsLoaded } = await import("../src/planner.ts");
  await import("../src/pages.ts");
  assert.equal(conceptsLoaded(), false, "importing the planner and the pages does not read concepts.csv");
  const src = fileURLToPath(new URL("../src/search/", import.meta.url));
  for (const f of readdirSync(src).filter((x) => x.endsWith(".ts"))) {
    const text = readFileSync(join(src, f), "utf8");
    assert.doesNotMatch(text, /concepts\.csv|from "\.\.\/planner\.ts"/, `${f} must not depend on concepts.csv or the legacy planner`);
  }
});

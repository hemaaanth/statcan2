// Browser checks of app.js history and race handling (review round 2), and of the search UX: the typing debounce, the
// in-flight status, left-aligned blank states and the angle bar's overflow cue. The page is served by pageRoutes with an empty
// db; /api/v1/plan, /api/v1/view and the rest are stubbed in the browser. Skips when Chromium cannot start.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import type { Browser, Page, Route } from "playwright";
import { pageRoutes } from "../src/pages.ts";
import type { ViewResult, ViewSpec } from "../src/spec.ts";

const spec = (pid: string): ViewSpec => ({ v: 1, layers: [{ pid, dims: { "1": { use: "fixed", members: { eq: 1 } } } }],
  time: { preset: "10Y" }, transform: "level", chart: { type: "line" } } as unknown as ViewSpec);
const PIDS = ["18100006", "18100004", "18100268"];

function fakeView(s: ViewSpec): ViewResult {
  const pid = s.layers[0].pid;
  const tn = `${pid.slice(0, 2)}-${pid.slice(2, 4)}-${pid.slice(4)}-01`;
  return {
    build_id: "v0", normalized_build_id: "n0", spec: s, title: `Chart ${pid}`, subtitle: "Canada", gap_note: null,
    gap_parts: { unpublished: null, time: null }, index_note: null, x: { kind: "time" },
    axes: [{ unit: "Index", scale: "units", unit_family: "index" }],
    series: [{ key: "L0:1=1", layer: 0, pid, name: "Canada", coordinate: [{ dimension_id: 1, dimension: "Geography", member_ids: [1], label: "Canada" }],
      kind: "observed", group_method: null, group_members: [], vectors: ["v1"], unit: "Index", scale: "units", unit_family: "index", axis: 0,
      color: 0, hidden: false, points: [["2025-01-01", "2025-01-01", 100, ""], ["2026-01-01", "2026-01-01", 103, ""]], gaps: [],
      coverage: { first: "2025-01-01", last: "2026-01-01" }, unpublished: false }],
    period: { from: "2025-01-01", to: "2026-01-01" }, notes: [], group_notes: [],
    sources: [{ pid, table_number: tn, title: `Table ${pid}`, family: "wds", frequency: "Monthly", citation: "c", url: "u", marks: [] }],
    warnings: [], links: { self: "http://x/api/v1/view", parquet: "http://x/p", csv: "http://x/c", png: "http://x/i", page: "http://x/" },
  } as unknown as ViewResult;
}
const planFor = (q: string) => ({ status: "ok", q, steps: [], planner: "openai", ms: 1, build_id: "v0", normalized_build_id: "n0",
  spec: spec(PIDS[0]), view: fakeView(spec(PIDS[0])),
  alternatives: PIDS.slice(1).map((pid) => ({ label: `Table ${pid} — Total`, spec: spec(pid) })) });

const db = { manifest: { build_id: "v0", summary: { ok: 0 }, tables: {}, built_at_utc: "2026-12-08T00:00:00Z" },
  normalized: { build_id: "n0", built_at_utc: "2026-12-08T00:00:00Z" }, info: new Map(), provenance: {} };

let server: ReturnType<typeof serve> | undefined, base = "", browser: Browser | undefined, why = "";
before(async () => {
  try {
    const { chromium } = await import("playwright");
    browser = await chromium.launch();
  } catch (e) { why = `chromium unavailable: ${(e as Error).message.split("\n")[0]}`; return; }
  const app = pageRoutes({ db, captureDir: undefined } as unknown as Parameters<typeof pageRoutes>[0]);
  await new Promise<void>((ok) => { server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => ok()); });
  base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
});
after(async () => { await browser?.close(); server?.close(); });

type OpenOpts = { plan?: (q: string) => unknown; viewport?: { width: number; height: number }; wait?: string };
/**
 * `view` decides each POST /api/v1/view; `posts` records every posted spec, `plans` every planned question (with its
 * time). `opts.plan` answers /api/v1/plan (default: an ok chart with two other angles); `holdPlans()` holds each plan
 * until the returned release runs.
 */
async function open(view: (s: ViewSpec, r: Route) => Promise<void> | void, opts: OpenOpts = {}) {
  const page = await browser!.newPage(opts.viewport ? { viewport: opts.viewport } : {});
  const errors: string[] = [];
  const posts: ViewSpec[] = [];
  const plans: { q: string; t: number }[] = [];
  let hold: Promise<void> | null = null;
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/api/v1/plan?*", async (r) => {
    const q = new URL(r.request().url()).searchParams.get("q") ?? "";
    plans.push({ q, t: Date.now() });
    if (hold) await hold;
    await r.fulfill({ json: (opts.plan ?? planFor)(q) }).catch(() => {});
  });
  await page.route("**/api/v1/view", async (r) => {
    const s = r.request().postDataJSON() as ViewSpec;
    posts.push(s);
    await view(s, r);
  });
  await page.route(/\/api\/v1\/(highlights|cubes|regions)/, (r) => r.fulfill({ status: 404, json: { error: "stub" } }));
  await page.goto(`${base}/`);
  await page.fill("#q", "inflation");
  await page.press("#q", "Enter");
  await page.waitForSelector(opts.wait ?? '.angles a[aria-current="true"][data-angle-idx="0"]');
  const holdPlans = () => { let release!: () => void; hold = new Promise<void>((r) => { release = r; }); return () => { hold = null; release(); }; };
  return { page, errors, posts, plans, holdPlans };
}
const ok = (s: ViewSpec, r: Route) => r.fulfill({ json: fakeView(s) });
const active = (page: Page) => page.evaluate(() => document.querySelector('.angles [aria-current="true"]')?.getAttribute("data-angle-idx") ?? null);
const pidOf = (search: string) => new URLSearchParams(search).get("s") ? search : "";

test("typing while an angle's /view is held: the old angles are disabled at once and no old-query entry is pushed", async (t) => {
  if (!browser) return t.skip(why);
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const { page, errors } = await open(async (s, r) => { await held; await r.fulfill({ json: fakeView(s) }).catch(() => {}); });
  const len0 = await page.evaluate(() => history.length);
  const url0 = await page.evaluate(() => location.search);
  await page.click('.angles a[data-angle-idx="2"]');
  await page.waitForFunction(() => document.querySelector('.angles a[data-angle-idx="2"]')?.getAttribute("aria-busy") === "true");
  // Type one key: well inside the 250 ms debounce, the old bar is already disabled.
  await page.type("#q", "x");
  const disabled = await page.evaluate(() => [...document.querySelectorAll("a[data-angle-idx]")].map((a) => a.getAttribute("aria-disabled")));
  assert.ok(disabled.length && disabled.every((d) => d === "true"), JSON.stringify(disabled));
  release();
  await page.waitForTimeout(150); // the held answer arrives (or was aborted) before the debounced plan runs
  assert.equal(await page.evaluate(() => history.length), len0, "no entry pushed for the old question");
  assert.equal(await page.evaluate(() => location.search), url0, "the URL still names the old chart, not the late angle");
  // The new question then plans and replaces the entry (typing never pushes).
  const typed = await page.inputValue("#q");
  assert.notEqual(typed.trim(), "inflation");
  await page.waitForFunction((q) => new URLSearchParams(location.search).get("q") === q, typed);
  assert.equal(await page.evaluate(() => history.length), len0);
  assert.deepEqual(errors, []);
  await page.close();
});

test("Back with a failing /view keeps the previous active angle; a later Back that succeeds restores that entry's angle", async (t) => {
  if (!browser) return t.skip(why);
  let fail = false;
  const { page, errors } = await open((s, r) => fail ? r.fulfill({ status: 500, json: { error: "boom" } }) : ok(s, r));
  await page.click('.angles a[data-angle-idx="1"]');
  await page.waitForSelector('.angles a[aria-current="true"][data-angle-idx="1"]');
  await page.click('.angles a[data-angle-idx="2"]');
  await page.waitForSelector('.angles a[aria-current="true"][data-angle-idx="2"]');
  fail = true;
  await page.evaluate(() => history.back());
  await page.waitForFunction(() => /boom/.test(document.body.innerText));
  assert.equal(await active(page), "2", "the restored entry's angle (1) is not marked active while chart 2 stays on screen");
  assert.match(await page.textContent("#head h1") ?? "", /Chart 18100268/);
  fail = false;
  await page.evaluate(() => history.back());
  await page.waitForFunction(() => document.querySelector("#head h1")?.textContent?.includes("Chart 18100006"));
  assert.equal(await active(page), "0");
  assert.ok(pidOf(await page.evaluate(() => location.search)));
  assert.deepEqual(errors, []);
  await page.close();
});

test("Back cancels a queued builder edit at once: it never posts and never aborts the restored view", async (t) => {
  if (!browser) return t.skip(why);
  const { page, posts } = await open(ok);
  await page.click('.angles a[data-angle-idx="1"]');
  await page.waitForSelector('.angles a[aria-current="true"][data-angle-idx="1"]');
  const before = posts.length;
  const aborted: string[] = [];
  page.on("requestfailed", (r) => { if (r.url().includes("/api/v1/view")) aborted.push(r.failure()?.errorText ?? "failed"); });
  // A builder edit (the same delegated change handler the builder's own controls use), then Back inside its 200 ms delay.
  await page.evaluate(() => {
    const b = document.getElementById("builder")!;
    const box = Object.assign(document.createElement("input"), { type: "checkbox", checked: true });
    box.dataset.act = "horizontal";
    b.append(box);
    box.dispatchEvent(new Event("change", { bubbles: true }));
    history.back();
  });
  await page.waitForTimeout(400); // past the edit's 200 ms delay
  const later = posts.slice(before);
  // Exactly one view: the restored entry's. Before the fix the queued edit's timer fired too, aborted it and posted again.
  assert.equal(later.length, 1, JSON.stringify(later.map((s) => s.chart)));
  assert.deepEqual(aborted, [], "the restored entry's view is not aborted by the cancelled edit");
  assert.ok(later.every((s) => !(s.chart as { horizontal?: boolean }).horizontal), JSON.stringify(later.map((s) => s.chart)));
  assert.equal(await active(page), "1");
  assert.ok(!(await page.evaluate(() => location.search)).includes("horizontal"));
  await page.close();
});

// ---------------------------------------------------------------- search UX (owner review of the visual proof page)

const noHScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
const hasClass = (page: Page, c: string) => page.evaluate((c) => document.body.classList.contains(c), c);
const shown = (page: Page, sel: string) => page.evaluate((sel) => { const e = document.querySelector(sel); return !!e && getComputedStyle(e).display !== "none"; }, sel);

test("typing plans 750 ms after the last key (3+ characters), Enter plans at once, an empty box goes home at once", async (t) => {
  if (!browser) return t.skip(why);
  const { page, plans, errors } = await open(ok);
  const n0 = plans.length;
  await page.fill("#q", "");
  await page.type("#q", "rent", { delay: 40 });
  const typed = Date.now();
  assert.ok(await hasClass(page, "typing"), "body.typing while the plan is pending");
  assert.ok(await shown(page, ".ask-hint"), "the Enter ↵ hint shows while typing");
  assert.equal(await page.textContent(".ask-hint"), "Enter ↵");
  await page.waitForTimeout(450);
  assert.equal(plans.length, n0, "no plan while the debounce is pending");
  await page.waitForTimeout(600);
  const rent = plans.filter((p) => p.q === "rent");
  assert.equal(rent.length, 1, JSON.stringify(plans.map((p) => p.q)));
  const wait = rent[0].t - typed;
  assert.ok(wait >= 650 && wait < 1100, `planned ${wait} ms after the last key`);
  assert.equal(plans.filter((p) => /^(r|re|ren)$/.test(p.q)).length, 0, "no plan for a partial word");
  await page.waitForFunction(() => !document.body.classList.contains("typing"));
  assert.ok(!(await shown(page, ".ask-hint")), "the hint goes once the plan runs");

  // An empty box goes home at once (no debounce, no planner call).
  const before = plans.length;
  await page.fill("#q", "");
  assert.equal(await page.evaluate(() => document.body.dataset.status), "idle");
  assert.ok(!(await shown(page, ".ask-hint")), "no hint on an empty box");
  // Under 3 characters: no auto plan, however long they wait; Enter plans at once.
  await page.type("#q", "ab");
  await page.waitForTimeout(1000);
  assert.equal(plans.length, before, "a 2-character question waits for Enter");
  const enter = Date.now();
  await page.press("#q", "Enter");
  await page.waitForTimeout(150);
  const ab = plans.find((p) => p.q === "ab");
  assert.ok(ab && ab.t - enter < 300, `Enter planned after ${ab ? ab.t - enter : "never"} ms`);
  assert.deepEqual(errors, []);
  await page.close();
});

test("a plan in flight: red progress line, 'Searching…' status, dimmed chart; a blank stage shows 'Searching Statistics Canada…'", async (t) => {
  if (!browser) return t.skip(why);
  const { page, holdPlans, errors } = await open(ok);
  // The live region stays mounted at rest (a screen reader then announces the first "Searching…"), empty and dotless.
  assert.deepEqual(await page.evaluate(() => ({ live: getComputedStyle(document.querySelector(".ask-status")!).display, text: document.getElementById("ask-status-text")!.textContent,
    dot: getComputedStyle(document.querySelector(".ask-dot")!).display })), { live: "flex", text: "", dot: "none" }, "status mounted, empty at rest");
  let release = holdPlans();
  await page.fill("#q", "rent in toronto");
  await page.press("#q", "Enter");
  await page.waitForFunction(() => document.body.classList.contains("searching"));
  await page.waitForTimeout(250); // the .15 s dim transition
  const s = await page.evaluate(() => ({
    loading: document.body.classList.contains("loading"), text: document.getElementById("ask-status-text")?.textContent,
    live: document.querySelector(".ask-status")?.getAttribute("aria-live"),
    status: getComputedStyle(document.querySelector(".ask-status")!).display,
    bar: getComputedStyle(document.querySelector(".progress")!, "::after").backgroundColor,
    head: getComputedStyle(document.getElementById("head")!).opacity, stage: getComputedStyle(document.querySelector(".stage")!).opacity,
    cover: getComputedStyle(document.querySelector(".searching-state")!).display,
  }));
  assert.deepEqual(s, { loading: true, text: "Searching…", live: "polite", status: "flex", bar: "rgb(216, 6, 33)", head: "0.45", stage: "0.45", cover: "none" });
  release();
  await page.waitForFunction(() => !document.body.classList.contains("loading"));
  await page.waitForTimeout(250);
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector(".stage")!).opacity), "1");
  assert.equal(await page.textContent("#ask-status-text"), "");

  // An angle switch is a view alone: "Loading…", nothing dimmed.
  let go!: () => void;
  const held = new Promise<void>((r) => { go = r; });
  await page.unroute("**/api/v1/view");
  await page.route("**/api/v1/view", async (r) => { await held; await r.fulfill({ json: fakeView(r.request().postDataJSON()) }).catch(() => {}); });
  await page.click('.angles a[data-angle-idx="1"]');
  await page.waitForFunction(() => document.body.classList.contains("loading"));
  assert.equal(await page.textContent("#ask-status-text"), "Loading…");
  assert.ok(!(await hasClass(page, "searching")));
  go();
  await page.waitForSelector('.angles a[aria-current="true"][data-angle-idx="1"]');

  // From the home screen there is no chart to dim: the stage says what is happening, left-aligned.
  await page.fill("#q", "");
  release = holdPlans();
  await page.fill("#q", "rent");
  await page.press("#q", "Enter");
  await page.waitForFunction(() => document.body.classList.contains("searching"));
  const cover = await page.evaluate(() => {
    const c = document.querySelector(".searching-state")!, m = c.querySelector(".blank-msg")!;
    return { display: getComputedStyle(c).display, text: m.textContent, align: getComputedStyle(m).textAlign, status: document.body.dataset.status };
  });
  assert.deepEqual(cover, { display: "flex", text: "Searching Statistics Canada…", align: "left", status: "idle" });
  release();
  await page.waitForFunction(() => document.body.dataset.status === "ok");
  assert.ok(!(await shown(page, ".searching-state")));
  assert.deepEqual(errors, []);
  await page.close();
});

const needMore = (q: string) => ({ status: "need_more", q, steps: [], planner: "openai", ms: 1, build_id: "v0", normalized_build_id: "n0",
  reason: "This could mean several different tables. Verified views that come close are listed below.",
  alternatives: PIDS.map((pid) => ({ label: `Milk production table ${pid} — Total`, spec: spec(pid) })) });
const noMatch = (q: string) => ({ status: "no_match", q, steps: [], planner: "openai", ms: 1, build_id: "v0", normalized_build_id: "n0",
  reason: "Statistics Canada does not publish United States data.", alternatives: [] });
/** Left edge and text-align of each selector's first match. */
const edges = (page: Page, sels: string[]) => page.evaluate((sels) => sels.map((s) => {
  const e = document.querySelector(s)!;
  return { left: Math.round(e.getBoundingClientRect().left), align: getComputedStyle(e).textAlign };
}), sels);

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`need_more and no_match are left-aligned on one edge with the angle rows (${viewport.width}×${viewport.height})`, async (t) => {
    if (!browser) return t.skip(why);
    const pick = await open(ok, { viewport, plan: needMore, wait: ".angle-list a" });
    const [head, reason, row] = await edges(pick.page, [".angle-pick .blank-msg", ".angle-pick .blank-reason", ".angle-list a"]);
    assert.equal(head.align, "left");
    assert.equal(reason.align, "left");
    assert.equal(head.left, row.left, "the heading starts where the angle rows start");
    assert.equal(reason.left, row.left);
    const box = await pick.page.evaluate(() => { const b = document.querySelector(".blank-idle")!.getBoundingClientRect(), s = document.getElementById("blank")!.getBoundingClientRect(); return { l: b.left - s.left, r: s.right - b.right }; });
    assert.ok(Math.abs(box.l - box.r) <= 1, `the block stays centred in the stage: ${JSON.stringify(box)}`);
    assert.ok(await noHScroll(pick.page), "no page overflow");
    assert.deepEqual(pick.errors, []);
    await pick.page.close();

    const refusal = await open(ok, { viewport, plan: noMatch, wait: ".blank-idle .blank-reason" });
    const [msg, why2] = await edges(refusal.page, [".blank-idle .blank-msg", ".blank-idle .blank-reason"]);
    assert.equal(await refusal.page.textContent(".blank-idle .blank-msg"), "Sorry, nothing found");
    assert.deepEqual([msg.align, why2.align], ["left", "left"]);
    assert.equal(msg.left, why2.left);
    assert.ok(await noHScroll(refusal.page));
    await refusal.page.close();
  });
}

test("angle bar overflow: no native scrollbar; fade and ‹ / › only on an edge with angles off-screen; both scroll and are tabbable when shown; nothing when all fit", async (t) => {
  if (!browser) return t.skip(why);
  const bar = (page: Page) => page.evaluate(() => {
    const w = document.querySelector(".angles-wrap")!, n = w.querySelector(".angles")!;
    return { right: w.hasAttribute("data-more-right"), left: w.hasAttribute("data-more-left"), more: getComputedStyle(w.querySelector(".angles-more")!).display,
      prev: getComputedStyle(w.querySelector(".angles-prev")!).display, fadeR: getComputedStyle(w, "::after").opacity, fadeL: getComputedStyle(w, "::before").opacity,
      x: n.scrollLeft, end: n.scrollWidth - n.clientWidth, scrollbar: getComputedStyle(n).scrollbarWidth, track: n.offsetHeight - n.clientHeight };
  });
  const phone = await open(ok, { viewport: { width: 390, height: 844 } });
  await phone.page.waitForTimeout(250);
  let b = await bar(phone.page);
  assert.ok(b.end > 0, "three angles overflow a phone");
  assert.equal(b.scrollbar, "none", "the native scrollbar is hidden");
  assert.equal(b.track, 0, "no scrollbar track takes room under the row");
  assert.deepEqual([b.right, b.left, b.more, b.prev, b.fadeR, b.fadeL], [true, false, "flex", "none", "1", "0"]);
  assert.ok(await noHScroll(phone.page), "the bar scrolls inside itself, never the page");
  await phone.page.click(".angles-more");
  await phone.page.waitForFunction(() => document.querySelector(".angles-wrap")!.hasAttribute("data-more-left"));
  await phone.page.waitForTimeout(250); // the fade's opacity transition
  b = await bar(phone.page);
  assert.ok(b.x > 0, "› scrolled the row right");
  assert.deepEqual([b.prev, b.fadeL], ["flex", "1"], "scrolled: the left fade and ‹ show");
  for (let i = 0; i < 5 && (await bar(phone.page)).right; i++) { await phone.page.click(".angles-more"); await phone.page.waitForTimeout(400); }
  await phone.page.waitForTimeout(250);
  b = await bar(phone.page);
  assert.deepEqual([b.right, b.left, b.more, b.prev, b.fadeR, b.fadeL], [false, true, "none", "flex", "0", "1"], "at the end: no right cue, left fade and ‹");
  const x0 = b.x;
  await phone.page.click(".angles-prev");
  await phone.page.waitForFunction((x) => document.querySelector(".angles")!.scrollLeft < x - 1, x0);
  for (let i = 0; i < 5 && (await bar(phone.page)).left; i++) { await phone.page.click(".angles-prev"); await phone.page.waitForTimeout(400); }
  await phone.page.waitForTimeout(250);
  b = await bar(phone.page);
  assert.deepEqual([b.x <= 1, b.right, b.left, b.prev, b.more], [true, true, false, "none", "flex"], "‹ scrolls back to the start");
  // Trackpad or touch scrolling still moves the row (the scrollbar is only hidden).
  await phone.page.evaluate(() => { document.querySelector(".angles")!.scrollLeft = 60; });
  await phone.page.waitForFunction(() => document.querySelector(".angles-wrap")!.hasAttribute("data-more-left"));
  assert.ok(await noHScroll(phone.page));

  // Keyboard: a shown ‹ / › is in the Tab order (‹ before the angles, › after), a hidden one is not. When the focused
  // button hides because the row reached that end, focus moves to the other button.
  const kb = phone.page;
  const focused = () => kb.evaluate(() => (document.activeElement as HTMLElement | null)?.className ?? "");
  const focusAngle = (which: "first" | "last") => kb.evaluate((w) => {
    const as = document.querySelectorAll<HTMLElement>(".angles a.angle");
    as[w === "first" ? 0 : as.length - 1].focus({ preventScroll: true });
  }, which);
  await kb.evaluate(() => { document.querySelector(".angles")!.scrollLeft = 0; });
  await kb.waitForFunction(() => !document.querySelector(".angles-wrap")!.hasAttribute("data-more-left"));
  await focusAngle("first");
  await kb.keyboard.press("Shift+Tab");
  assert.notEqual(await focused(), "angles-prev", "a hidden ‹ is not in the Tab order");
  await kb.evaluate(() => { document.querySelector(".angles")!.scrollLeft = 60; });
  await kb.waitForFunction(() => document.querySelector(".angles-wrap")!.hasAttribute("data-more-left"));
  await focusAngle("first");
  await kb.keyboard.press("Shift+Tab");
  assert.equal(await focused(), "angles-prev", "Shift+Tab from the first angle reaches a shown ‹");
  await focusAngle("last");
  await kb.keyboard.press("Tab");
  assert.equal(await focused(), "angles-more", "Tab from the last angle reaches a shown ›");
  for (let i = 0; i < 8 && (await focused()) === "angles-more"; i++) { await kb.keyboard.press("Enter"); await kb.waitForTimeout(400); }
  b = await bar(kb);
  assert.deepEqual([b.right, b.more, await focused()], [false, "none", "angles-prev"], "› hid at the end: focus moved to ‹");
  for (let i = 0; i < 8 && (await focused()) === "angles-prev"; i++) { await kb.keyboard.press("Enter"); await kb.waitForTimeout(400); }
  b = await bar(kb);
  assert.deepEqual([b.x <= 1, b.left, b.prev, await focused()], [true, false, "none", "angles-more"], "‹ hid at the start: focus moved to ›");
  assert.deepEqual(phone.errors, []);
  await phone.page.close();

  const desk = await open(ok, { viewport: { width: 1440, height: 900 } });
  b = await bar(desk.page);
  assert.deepEqual([b.end <= 0, b.right, b.left, b.more, b.prev, b.scrollbar], [true, false, false, "none", "none", "none"], "every angle fits: no fade, no ‹ ›");
  assert.ok(await noHScroll(desk.page));
  await desk.page.close();
});

// The in-flow status at the right of the box (Enter ↵, Searching…, Loading…) never overlaps the typed text, never passes
// the box's right edge, and the box never reaches the wordmark or the nav's About link, at phone, tablet and desktop
// widths (1208 and 1240 sit just above the old in-flow breakpoint, where the centred box used to run under About).
const LONG_Q = "average weekly earnings of registered nurses in british columbia compared with alberta and ontario since 2015";
const askGeometry = (page: Page, sel: string) => page.evaluate((sel) => {
  const r = (e: Element | null) => { if (!e) return null; const b = e.getBoundingClientRect(); return b.width > 0 && getComputedStyle(e).display !== "none" ? { left: b.left, right: b.right } : null; };
  const about = [...document.querySelectorAll(".topbar nav a")].find((a) => a.textContent!.trim() === "About") ?? null;
  return { form: r(document.querySelector(".topbar .ask")), q: r(document.getElementById("q")), status: r(document.querySelector(sel)), about: r(about),
    brand: r(document.querySelector(".topbar .brand")), vw: document.documentElement.clientWidth,
    text: document.querySelector(sel)?.textContent?.trim() ?? "" };
}, sel);
const assertAsk = (g: Awaited<ReturnType<typeof askGeometry>>, what: string) => {
  assert.ok(g.form && g.q && g.status, `${what}: box, input and status all shown ${JSON.stringify(g)}`);
  assert.ok(g.status!.right <= g.form!.right + 1, `${what}: the status stays inside the box ${JSON.stringify(g)}`);
  assert.ok(g.q!.right <= g.status!.left + 1, `${what}: the status never overlaps the typed text ${JSON.stringify(g)}`);
  if (g.about) assert.ok(g.status!.right + 8 <= g.about.left && g.form!.right + 8 <= g.about.left, `${what}: clear of the About link ${JSON.stringify(g)}`);
  assert.ok(g.brand && g.brand.right + 8 <= g.form!.left, `${what}: clear of the wordmark ${JSON.stringify(g)}`);
  // With room on both sides (wide screens) the box is centred on the viewport, so it sits at the same x on every page.
  if (g.vw >= 1340) assert.ok(Math.abs((g.form!.left + g.form!.right) / 2 - g.vw / 2) <= 1, `${what}: centred on the viewport ${JSON.stringify(g)}`);
};
for (const width of [390, 768, 900, 960, 1024, 1208, 1240, 1280, 1440]) {
  test(`search box at ${width}px: Enter ↵, Searching… and Loading… sit in flow beside the input, inside the box, clear of About`, async (t) => {
    if (!browser) return t.skip(why);
    let holdView = false, releaseView = () => {};
    const { page, holdPlans, errors } = await open(async (s, r) => {
      if (holdView) await new Promise<void>((res) => { releaseView = res; });
      await r.fulfill({ json: fakeView(s) }).catch(() => {});
    }, { viewport: { width, height: 800 } });
    // Idle: the live region stays mounted but takes no room, so the input reaches the box's right edge.
    let g = await page.evaluate(() => { const q = document.getElementById("q")!.getBoundingClientRect(), f = document.querySelector(".topbar .ask")!.getBoundingClientRect(),
      s = document.querySelector(".ask-status")!; return { gap: f.right - q.right, w: s.getBoundingClientRect().width, live: s.getAttribute("aria-live"), shown: getComputedStyle(s).display }; });
    assert.ok(g.gap <= 1 && g.w === 0 && g.live === "polite" && g.shown !== "none", `idle status collapsed but mounted ${JSON.stringify(g)}`);
    for (const query of ["rent", LONG_Q]) {
      await page.fill("#q", query); // typing: Enter ↵ (the plan waits 750 ms)
      assertAsk(await askGeometry(page, ".ask-hint"), `${width}px Enter ↵ "${query.slice(0, 12)}"`);
      const release = holdPlans();
      await page.press("#q", "Enter");
      await page.waitForFunction(() => document.getElementById("ask-status-text")!.textContent === "Searching…");
      const s = await askGeometry(page, ".ask-status");
      assert.equal(s.text, "Searching…");
      assertAsk(s, `${width}px Searching… "${query.slice(0, 12)}"`);
      release();
      await page.waitForFunction(() => !document.body.classList.contains("loading"));
    }
    // Loading…: an angle switch with the long query still in the box.
    holdView = true;
    await page.click('.angles a[data-angle-idx="1"]');
    await page.waitForFunction(() => document.getElementById("ask-status-text")!.textContent === "Loading…");
    const l = await askGeometry(page, ".ask-status");
    assert.equal(l.text, "Loading…");
    assertAsk(l, `${width}px Loading…`);
    holdView = false;
    releaseView();
    await page.waitForFunction(() => !document.body.classList.contains("loading"));
    assert.ok(await noHScroll(page), "no page overflow");
    assert.deepEqual(errors, []);
    await page.close();
  });
}

test("Back or Forward before the debounce fires drops the typed plan and its Enter ↵ hint", async (t) => {
  if (!browser) return t.skip(why);
  const { page, plans, errors } = await open(ok);
  await page.fill("#q", "rent");
  await page.press("#q", "Enter");
  await page.waitForFunction(() => new URLSearchParams(location.search).get("q") === "rent" && new URLSearchParams(location.search).has("s"));
  await page.waitForSelector('.angles a[aria-current="true"]:not([aria-disabled])');
  await page.type("#q", " food");
  assert.ok(await hasClass(page, "typing"));
  assert.ok(await shown(page, ".ask-hint"));
  await page.goBack();
  await page.waitForFunction(() => new URLSearchParams(location.search).get("q") === "inflation");
  assert.equal(await page.inputValue("#q"), "inflation");
  assert.ok(!(await hasClass(page, "typing")), "popstate clears body.typing");
  assert.ok(!(await shown(page, ".ask-hint")), "no stale Enter ↵ hint");
  await page.waitForTimeout(1000);
  assert.equal(plans.filter((p) => p.q.includes("food")).length, 0, "the typed plan never ran");
  assert.ok(!(await shown(page, ".ask-hint")));
  await page.waitForSelector('.angles a[aria-current="true"]:not([aria-disabled])');

  // Forward too.
  await page.type("#q", " food");
  assert.ok(await hasClass(page, "typing"));
  await page.goForward();
  await page.waitForFunction(() => new URLSearchParams(location.search).get("q") === "rent");
  assert.ok(!(await hasClass(page, "typing")));
  assert.ok(!(await shown(page, ".ask-hint")));
  assert.deepEqual(errors, []);
  await page.close();
});

test("editing the shown question and back again before it plans re-enables its angles", async (t) => {
  if (!browser) return t.skip(why);
  const { page, plans, errors } = await open(ok);
  const disabled = () => page.evaluate(() => [...document.querySelectorAll(".angles a[data-angle-idx]")].map((a) => a.getAttribute("aria-disabled") === "true" || a.hasAttribute("tabindex")));
  for (const shown of ["inflation", "ai"]) {
    if (shown !== "inflation") {
      await page.fill("#q", shown);
      await page.press("#q", "Enter");
      await page.waitForFunction((q) => new URLSearchParams(location.search).get("q") === q && new URLSearchParams(location.search).has("s"), shown);
      await page.waitForSelector('.angles a[aria-current="true"]:not([aria-disabled])');
    }
    const n = plans.length;
    await page.press("#q", "End");
    await page.keyboard.type("d");
    assert.ok((await disabled()).every(Boolean), `typing "${shown}d" disables the old angles`);
    await page.keyboard.press("Backspace");
    assert.equal(await page.inputValue("#q"), shown);
    assert.deepEqual(await disabled(), [false, false, false], `back on "${shown}": the angles are live again`);
    assert.ok(!(await hasClass(page, "typing")), "no Enter ↵ hint");
    await page.waitForTimeout(1000);
    assert.equal(plans.length, n, "nothing planned");
    // The revived bar works: switching an angle shows it.
    await page.click('.angles a[data-angle-idx="1"]');
    await page.waitForSelector('.angles a[aria-current="true"][data-angle-idx="1"]');
    assert.equal(new URL(page.url()).searchParams.get("q"), shown);
  }
  assert.deepEqual(errors, []);
  await page.close();
});

test("typing and undoing during a Back restore re-runs the Back chart: no older angle revived, the URL matches the screen", async (t) => {
  if (!browser) return t.skip(why);
  let gate: Promise<void> | null = null;
  const { page, posts, plans, errors } = await open(async (s, r) => { if (gate) await gate; await r.fulfill({ json: fakeView(s) }).catch(() => {}); });
  await page.click('.angles a[data-angle-idx="1"]');
  await page.waitForSelector('.angles a[aria-current="true"][data-angle-idx="1"]');
  let release!: () => void;
  gate = new Promise<void>((r) => { release = r; });
  const n = posts.length, p0 = plans.length;
  await page.goBack(); // restores angle 0; its /view is held
  await page.waitForFunction(() => document.body.classList.contains("loading"));
  const backUrl = new URL(page.url()).search;
  await page.press("#q", "End");
  await page.keyboard.type("x"); // aborts the restore
  await page.keyboard.press("Backspace");
  const mid = await page.evaluate(() => ({
    live: [...document.querySelectorAll(".angles a[data-angle-idx]")].filter((a) => a.getAttribute("aria-disabled") !== "true").length,
    typing: document.body.classList.contains("typing"), loading: document.body.classList.contains("loading") }));
  assert.deepEqual(mid, { live: 0, typing: false, loading: true }, "the pre-Back bar stays disabled while the Back chart runs again");
  assert.equal(posts.length, n + 2, "the restore, then the same spec again on undo");
  assert.equal(posts.at(-1)!.layers[0].pid, PIDS[0]);
  release(); gate = null;
  await page.waitForSelector('.angles a[aria-current="true"][data-angle-idx="0"]:not([aria-disabled])');
  assert.equal(new URL(page.url()).search, backUrl, "the URL still names the chart on screen");
  assert.ok(new URL(page.url()).searchParams.has("s"));
  await page.waitForTimeout(1000);
  assert.equal(plans.length, p0, "no plan");
  assert.deepEqual(errors, []);
  await page.close();
});

test("editing back to any settled answer (one chart, need_more, no_match) plans nothing and drops the Enter ↵ hint", async (t) => {
  if (!browser) return t.skip(why);
  const solo = (q: string) => ({ ...planFor(q), alternatives: [] });
  const answer = (q: string) => q === "us jobs" ? noMatch(q) : q === "milk" ? needMore(q) : solo(q);
  const { page, plans, errors } = await open(ok, { plan: answer, wait: 'body[data-status="ok"]' });
  for (const [q, status] of [["inflation", "ok"], ["milk", "need_more"], ["us jobs", "no_match"]]) {
    if (q !== "inflation") {
      await page.fill("#q", q);
      await page.press("#q", "Enter");
      await page.waitForFunction((st) => document.body.dataset.status === st && !document.body.classList.contains("loading"), status);
    }
    const n = plans.length;
    await page.press("#q", "End");
    await page.keyboard.type("s");
    assert.ok(await hasClass(page, "typing"), `typing "${q}s"`);
    await page.keyboard.press("Backspace");
    assert.ok(!(await hasClass(page, "typing")), `back on "${q}": no Enter ↵`);
    assert.ok(!(await shown(page, ".ask-hint")));
    await page.waitForTimeout(1000);
    assert.equal(plans.length, n, `back on "${q}": nothing planned`);
    assert.equal(await page.evaluate(() => document.body.dataset.status), status);
    if (status === "need_more") assert.equal(await page.locator('.angle-list a[aria-disabled="true"]').count(), 0, "picker rows live again");
  }
  assert.deepEqual(errors, []);
  await page.close();
});

/** A builder edit through the builder's own delegated change handler (as in the Back test above). */
const builderEdit = () => {
  const b = document.getElementById("builder")!;
  const box = Object.assign(document.createElement("input"), { type: "checkbox", checked: true });
  box.dataset.act = "horizontal";
  b.append(box);
  box.dispatchEvent(new Event("change", { bubbles: true }));
};
const typeBox = (v: string) => { const q = document.getElementById("q") as HTMLInputElement; q.value = v; q.dispatchEvent(new Event("input", { bubbles: true })); };

test("a builder edit cut off by typing resumes on undo with its angle bar; a queued edit timer never aborts it", async (t) => {
  if (!browser) return t.skip(why);
  const { page, posts, plans, errors } = await open(ok);
  const aborted: string[] = [];
  page.on("requestfailed", (r) => { if (r.url().includes("/api/v1/view")) aborted.push(r.failure()?.errorText ?? "failed"); });
  await page.click('.angles a[data-angle-idx="1"]');
  await page.waitForSelector('.angles a[aria-current="true"][data-angle-idx="1"]');
  const settle = async () => {
    await page.waitForTimeout(600); // past the edit's 200 ms delay
    await page.waitForFunction(() => !document.body.classList.contains("loading"));
    return page.evaluate(() => ({
      active: document.querySelector('.angles a[aria-current="true"]')?.getAttribute("data-angle-idx") ?? null,
      disabled: document.querySelectorAll('.angles a[aria-disabled="true"]').length,
      hist: (history.state as { angles?: { active: number } } | null)?.angles?.active ?? null }));
  };

  // 1. Edit, then type a letter inside the 200 ms delay (cancels it), then undo: the edit runs with the angles kept.
  let n = posts.length;
  await page.evaluate(`(${builderEdit})(); (${typeBox})("inflationx")`);
  await page.evaluate(`(${typeBox})("inflation")`);
  let r = await settle();
  assert.deepEqual(r, { active: "1", disabled: 0, hist: 1 }, "the resumed edit lands with angle 1 active and live");
  assert.equal(posts.length - n, 1, "one post: the resumed edit");
  assert.equal((posts.at(-1)!.chart as { horizontal?: boolean }).horizontal, true, "it is the edited spec");

  // 2. Typing before the edit, undo inside its 200 ms delay: the queued timer must not abort the resumed view.
  n = posts.length;
  await page.evaluate(`(${typeBox})("inflationy"); (${builderEdit})(); (${typeBox})("inflation")`);
  r = await settle();
  assert.equal(r.active, "1");
  assert.equal(r.disabled, 0);
  assert.deepEqual(aborted, [], "no /view aborted");
  assert.equal(posts.length - n, 1, "exactly one post");
  assert.equal((posts.at(-1)!.chart as { horizontal?: boolean }).horizontal, true);
  assert.equal(plans.filter((p) => p.q !== "inflation").length, 0, "no plan for a typed variant");
  assert.deepEqual(errors, []);
  await page.close();
});

test("a builder edit after typing a different query (before 750 ms) lands with its angle bar and history angles", async (t) => {
  if (!browser) return t.skip(why);
  const { page, posts, plans, errors } = await open(ok);
  await page.click('.angles a[data-angle-idx="1"]');
  await page.waitForSelector('.angles a[aria-current="true"][data-angle-idx="1"]');
  const n = posts.length;
  // Type a different query (retires the angles, queues a plan), then edit in the builder before the debounce fires.
  await page.evaluate(`(${typeBox})("inflation rent"); (${builderEdit})()`);
  await page.waitForTimeout(600); // the edit's 200 ms delay runs out normally; nothing cancels it
  await page.waitForFunction(() => !document.body.classList.contains("loading"));
  const r = await page.evaluate(() => ({
    bar: !!document.querySelector(".angles"),
    active: document.querySelector('.angles a[aria-current="true"]')?.getAttribute("data-angle-idx") ?? null,
    hist: (history.state as { angles?: { active: number } } | null)?.angles?.active ?? null }));
  assert.deepEqual(r, { bar: true, active: "1", hist: 1 }, "the edited chart keeps the angle bar (angle 1 active) and the history entry keeps the angles");
  assert.equal(posts.length - n, 1, "one post: the edit");
  assert.equal((posts.at(-1)!.chart as { horizontal?: boolean }).horizontal, true, "it is the edited spec");
  await page.waitForTimeout(400); // past the 750 ms debounce
  assert.equal(plans.filter((p) => p.q === "inflation rent").length, 0, "the edit dropped the typed plan");
  assert.deepEqual(errors, []);
  await page.close();
});

test("a builder edit that drops a typed draft puts the chart's question back in the box, so the restored bar's angles click", async (t) => {
  if (!browser) return t.skip(why);
  const { page, posts, plans, errors } = await open(ok);
  await page.click('.angles a[data-angle-idx="1"]');
  await page.waitForSelector('.angles a[aria-current="true"][data-angle-idx="1"]');
  await page.evaluate(`(${typeBox})("inflation rent"); (${builderEdit})()`);
  assert.equal(await page.inputValue("#q"), "inflation", "the box shows the edited chart's question at once");
  await page.waitForTimeout(600);
  await page.waitForFunction(() => !document.body.classList.contains("loading"));
  assert.equal(await page.locator('.angles a[aria-disabled="true"]').count(), 0, "the restored bar is live");
  const n = posts.length;
  await page.click('.angles a[data-angle-idx="2"]');
  await page.waitForSelector('.angles a[aria-current="true"][data-angle-idx="2"]');
  assert.equal(posts.length - n, 1, "the click posted angle 2's view");
  assert.equal(posts.at(-1)!.layers[0].pid, PIDS[2]);
  assert.equal(new URL(page.url()).searchParams.get("q"), "inflation");
  await page.waitForTimeout(400);
  assert.equal(plans.filter((p) => p.q === "inflation rent").length, 0, "the typed draft never planned");
  assert.deepEqual(errors, []);
  await page.close();
});

test("a builder edit during a pending Back restore keeps the Back entry's angles, never the previous question's", async (t) => {
  if (!browser) return t.skip(why);
  let gate: Promise<void> | null = null;
  const { page, posts, errors } = await open(async (s, r) => { if (gate) await gate; await r.fulfill({ json: fakeView(s) }).catch(() => {}); });
  const angleQ = () => page.evaluate(() => ({
    hist: (history.state as { angles?: { q: string } } | null)?.angles?.q ?? null,
    bar: [...new Set([...document.querySelectorAll(".angles a[data-angle-idx]")].map((a) => new URL((a as HTMLAnchorElement).href).searchParams.get("q")))] }));
  // a) the edit right after Back; b) typing first (which retires the on-screen "rent" bar), then the edit.
  for (const typed of [null, "inflation x"]) {
    // Two questions in history: "inflation", then "rent" (each with its own angles).
    await page.fill("#q", "rent");
    await page.press("#q", "Enter");
    await page.waitForFunction(() => new URLSearchParams(location.search).get("q") === "rent" && new URLSearchParams(location.search).has("s"));
    await page.waitForSelector('.angles a[aria-current="true"]:not([aria-disabled])');
    assert.deepEqual(await angleQ(), { hist: "rent", bar: ["rent"] });
    let release!: () => void;
    gate = new Promise<void>((r) => { release = r; });
    await page.goBack(); // back to "inflation"; its /view is held, so the "rent" bar is still on screen
    await page.waitForFunction(() => document.body.classList.contains("loading"));
    const n = posts.length;
    await page.evaluate(typed ? `(${typeBox})(${JSON.stringify(typed)}); (${builderEdit})()` : `(${builderEdit})()`);
    assert.equal((await angleQ()).hist, "inflation", `${typed ?? "no typing"}: the edit's history entry keeps the Back entry's angles`);
    release(); gate = null;
    await page.waitForTimeout(600);
    await page.waitForFunction(() => !document.body.classList.contains("loading"));
    assert.deepEqual(await angleQ(), { hist: "inflation", bar: ["inflation"] }, `${typed ?? "no typing"}: the edited chart lands with the "inflation" bar`);
    assert.equal((posts.at(-1)!.chart as { horizontal?: boolean }).horizontal, true, "the last post is the edit");
    assert.ok(posts.length > n);
    assert.equal(await page.inputValue("#q"), "inflation");
  }
  assert.deepEqual(errors, []);
  await page.close();
});

test("a server-rendered answer is settled: type and undo on a shared link or a blank state never re-plans it", async (t) => {
  if (!browser) return t.skip(why);
  const states = {
    chart: { q: "inflation", plan: null, spec: spec(PIDS[1]), view: fakeView(spec(PIDS[1])), edited: true, error: null },
    pick: { q: "milk", plan: needMore("milk"), spec: null, view: null, edited: false, error: null },
    refusal: { q: "us jobs", plan: noMatch("us jobs"), spec: null, view: null, edited: false, error: null },
  };
  for (const [name, st] of Object.entries(states)) {
    const page = await browser.newPage();
    const errors: string[] = [], plans: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/api/v1/plan?*", (r) => { plans.push(new URL(r.request().url()).searchParams.get("q") ?? ""); return r.fulfill({ json: planFor("x") }); });
    await page.route("**/api/v1/view", (r) => r.fulfill({ json: fakeView(r.request().postDataJSON()) }));
    await page.route("**/api/v1/{highlights,cubes,regions}*", (r) => r.fulfill({ json: {} }));
    // Serve the page with this answer already in its server state (the test server has no tables to answer from).
    await page.route((u) => u.pathname === "/", async (r) => {
      const html = await (await r.fetch()).text();
      await r.fulfill({ contentType: "text/html", body: html.replace(/(<script type="application\/json" id="app-state">)[\s\S]*?(<\/script>)/, (_m, a, b) => a + JSON.stringify(st).replaceAll("<", "\\u003c") + b) });
    });
    await page.goto(`${base}/?q=${encodeURIComponent(st.q)}`);
    const status = await page.evaluate(() => document.body.dataset.status);
    assert.equal(status, { chart: "ok", pick: "need_more", refusal: "no_match" }[name], name);
    await page.press("#q", "End");
    await page.keyboard.type("s");
    await page.keyboard.press("Backspace");
    assert.ok(!(await hasClass(page, "typing")), `${name}: no Enter ↵ after undo`);
    await page.waitForTimeout(1000);
    assert.deepEqual(plans, [], `${name}: the planner never ran`);
    assert.equal(await page.evaluate(() => document.body.dataset.status), status);
    if (name === "chart") assert.ok((await page.locator('.angles a[aria-disabled="true"]').count()) === 0);
    assert.deepEqual(errors, [], name);
    await page.close();
  }
});

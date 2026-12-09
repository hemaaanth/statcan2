// The app screen: type → GET /api/v1/plan → chart; builder edits → POST /api/v1/view. First paint is server-rendered from the same state.
import { initBuilder } from "./builder.js";
import { screenshotSpec, clearChart, drawChart } from "./chart.js";
import { PUBLIC_ORIGIN } from "./export-layout.js";
import { typingDemo } from "./demo.js";
import { decodeSpec, encodeSpec, liveAngle, normQ, parts, planAngles, portableSpec, switchAngle } from "./render.js";

const $ = (id) => document.getElementById(id);
const els = { q: $("q"), head: $("head"), chart: $("chart"), blank: $("blank"), rail: $("rail"), builder: $("builder"), toggle: $("builder-toggle"),
  panels: { table: $("p-table"), notes: $("p-notes"), download: $("p-download"), cite: $("p-cite"), api: $("p-api") } };
const state = JSON.parse($("app-state").textContent);
// The question's angles (render.js planAngles) outlive the plan: angle clicks, builder edits and Back/Forward run views
// without the planner, so the angles travel in state and in each history entry.
if (state.angles === undefined) state.angles = planAngles(state.plan, state.view);
const hist = () => (state.angles ? { angles: state.angles } : null);

let planTimer, planCtrl, viewTimer, viewCtrl, seq = 0;
/** Typing plans this long after the last key (the planner takes about 800 ms); Enter plans at once. */
const PLAN_DEBOUNCE_MS = 750;
/** A shorter question waits for more letters or Enter. */
const PLAN_MIN_CHARS = 3;
const inflight = { plan: 0, view: 0 };
const statusText = $("ask-status-text");
/**
 * Requests in flight. `loading` shows the progress line and the status at the right of the box: "Searching…" while a
 * plan runs, "Loading…" for a view alone (an angle switch, a builder edit, Back). `searching` (a plan) dims the chart it
 * will replace, or covers a blank stage with "Searching Statistics Canada…" (app.css).
 */
const busy = (d, kind = "view") => {
  inflight[kind] = Math.max(0, inflight[kind] + d);
  const searching = inflight.plan > 0, loading = searching || inflight.view > 0;
  document.body.classList.toggle("loading", loading);
  document.body.classList.toggle("searching", searching);
  const text = searching ? "Searching…" : loading ? "Loading…" : "";
  if (statusText.textContent !== text) statusText.textContent = text;
};

/**
 * The URL names the exact chart: `s` is the resolved spec the server returned (ViewResult.spec: member ids, chart type,
 * horizontal, sort, colours, hidden series, transform, time), so a link never re-runs the planner. `q` only refills the
 * box. Before a view arrives (a builder edit in flight) the spec as edited stands in. Blank states carry only `q`.
 */
function url() {
  const p = new URLSearchParams();
  if (state.q.trim()) p.set("q", state.q);
  // A builder edit in flight: its spec, as edited. Otherwise the resolved spec of the chart on screen.
  const spec = state.pending ? state.spec : state.view?.spec;
  if (spec) p.set("s", encodeSpec(portableSpec(spec)));
  const s = p.toString();
  return `${s ? `/?${s}` : "/"}${location.hash.startsWith("#p-") ? location.hash : ""}`;
}

function paint() {
  const p = parts(state);
  document.body.dataset.status = p.status;
  els.head.innerHTML = p.head;
  watchAngles();
  if (p.status === "ok" && !p.blank) {
    els.blank.hidden = true;
    els.blank.innerHTML = "";
    drawChart(els.chart, state.view, `${state.view.title}. ${state.view.subtitle}`);
  } else {
    clearChart();
    els.chart.removeAttribute("aria-label");
    els.blank.innerHTML = p.blank;
    els.blank.hidden = false;
    if (p.status === "idle") demo.start();
  }
  for (const k of Object.keys(els.panels)) els.panels[k].querySelector(".panel-body").innerHTML = p[k];
  els.rail.querySelector('[data-tab="notes"] .count').textContent = p.counts.notes || "";
  els.rail.querySelector('[data-tab="cite"] .count').textContent = p.counts.cite > 1 ? p.counts.cite : "";
  document.title = `${p.status === "ok" ? state.view.title : state.q.trim() || "Home"} · statcan(2)`;
  // The builder lives with a chart: the planner's blank states close it. "error" keeps it, so a bad edit can be undone there.
  if (p.status !== "ok" && p.status !== "error" && !els.builder.hidden) setBuilder(false, false);
  else if (!els.builder.hidden) builder.render();
  // A popover belongs to the chart it describes: blank states close it; a new chart keeps it open, re-anchored.
  if (p.status !== "ok" && openTab) setPopover(null, { focus: false });
  else placePopover();
}

// ---------------------------------------------------------------- typing → plan

/**
 * `push`: true on submit (Enter) so Back returns to the previous chart; typing replaces the current entry.
 * The entry is written twice: at once with only `q` (the old chart's `s` would be wrong now), then with the resolved
 * spec when the view lands (setView).
 */
async function plan(q, { push = false } = {}) {
  planCtrl?.abort();
  viewCtrl?.abort();
  clearTimeout(viewTimer);
  const id = ++seq;
  cancelTyping();
  settledQ = ahead = null;
  state.q = q;
  state.edited = false;
  state.pending = false;
  // Write only `q` now (the old chart's `s` would be wrong); setView adds the new chart's `s` when it lands.
  const shown = state.view;
  state.view = null;
  history[push ? "pushState" : "replaceState"](null, "", url());
  state.view = shown; // the old chart stays on screen until the new one arrives
  retireAngles();
  if (!q.trim()) { Object.assign(state, { plan: null, spec: null, view: null, error: null, angles: null }); return paint(); }
  planCtrl = new AbortController();
  let body;
  busy(1, "plan");
  try {
    const r = await fetch(`/api/v1/plan?q=${encodeURIComponent(q)}&view=1`, { signal: planCtrl.signal });
    body = await r.json();
    if (!r.ok) throw new Error(body.error || `plan failed (${r.status})`);
  } catch (e) {
    if (e.name !== "AbortError" && id === seq) { state.error = e.message; paint(); }
    return;
  } finally { busy(-1, "plan"); }
  if (id !== seq) return;
  state.plan = body;
  state.angles = planAngles(body, body.view);
  state.spec = body.spec ?? null;
  state.error = null;
  // The old chart stays up while the spec runs, if the planner did not attach a view.
  if (body.status === "ok" && body.spec && !body.view) return runView(id, undefined, "plan");
  setView(body.view ?? null);
}

/** Angles retired by typing alone, kept so they come back if the box returns to the shown question (reviveAngles). */
let retired = null;
/** The question whose answer (a chart, need_more or no_match) is on screen and in the URL; set by setView, dropped by plan. */
let settledQ = null;
/**
 * The URL already names `state.spec` but its view has not landed: a Back/Forward restore or a builder edit (`restore`
 * carries the angles to put back when it lands). Typing aborts that view; editing back to the question re-runs it, so the screen catches up
 * with the URL. Cleared when a view lands (setView) or a plan starts.
 */
let ahead = null;
/**
 * The bar on screen belongs to the previous question: drop it from state and disable its links until the new plan
 * paints, so a click on it can neither cancel this search nor pair the new `q` with the old question's chart.
 */
function retireAngles({ undo = false } = {}) {
  retired = undo && state.angles ? state.angles : null;
  state.angles = null;
  for (const a of document.querySelectorAll("a[data-angle-idx]")) { a.setAttribute("aria-disabled", "true"); a.tabIndex = -1; }
}

/**
 * The box is back on the settled question on screen (typing "aid", then backspacing to "ai"): the retired bar is live
 * again. A plan, Back or new angles drop the retired bar, so it can never pair with another chart.
 */
function reviveAngles() {
  if (retired && !state.angles && normQ(retired.q) === normQ(state.q)) {
    state.angles = retired;
    for (const a of document.querySelectorAll('a[data-angle-idx][aria-disabled="true"]')) { a.removeAttribute("aria-disabled"); a.removeAttribute("tabindex"); }
  }
  retired = null;
}

/** A pending typed plan is dropped (Back, Enter, an angle switch, a builder edit): its "Enter ↵" hint goes with it. */
function cancelTyping() {
  clearTimeout(planTimer);
  document.body.classList.remove("typing");
}

/** A new chart (or none): show it and write its resolved spec into the current history entry (a new one if `push`). */
function setView(view, { push = false } = {}) {
  settledQ = state.q;
  ahead = null;
  state.view = view;
  state.pending = false;
  // The builder edits this spec and posts it back, so it must be one the server accepts (no empty `in`).
  if (view) state.spec = portableSpec(view.spec);
  // The main answer's angle is named by its chart title once that chart lands.
  const a = state.angles?.items[state.angles.active];
  if (view && a && a.label == null) a.label = view.title;
  history[push ? "pushState" : "replaceState"](hist(), "", url());
  paint();
}

/**
 * Typing a new question cancels the old one at once, not after the debounce: an angle switch, builder edit or plan in
 * flight is dropped (so it can never push an entry for the old question), and the old bar is disabled. An empty box
 * goes home at once; a question of 3 or more characters plans 750 ms after the last key; a shorter one waits for more
 * letters or Enter. Until it plans, "Enter ↵" shows in the box (body.typing). Editing back to the question on screen
 * before it plans revives its bar and plans nothing.
 */
els.q.addEventListener("input", () => {
  clearTimeout(planTimer);
  const q = els.q.value;
  const changed = normQ(q) !== normQ(state.q);
  if (changed) {
    ++seq;
    clearTimeout(viewTimer);
    viewCtrl?.abort();
    planCtrl?.abort();
    if (state.angles) retireAngles({ undo: true });
  }
  if (!q.trim()) return plan(q);
  if (!changed && ahead) {
    // Back on a question whose Back/Forward or builder view the typing aborted: run it again, never revive older angles.
    cancelTyping();
    clearTimeout(viewTimer); // a queued builder edit would abort the resumed view
    retired = null;
    return runView(++seq, ahead.restore);
  }
  // Back on the question being shown, any answer (or being planned): nothing to plan again.
  const settled = !changed && (inflight.plan > 0 || (settledQ !== null && normQ(settledQ) === normQ(state.q)));
  if (settled) reviveAngles();
  const pending = !settled;
  document.body.classList.toggle("typing", pending);
  if (pending && q.trim().length >= PLAN_MIN_CHARS) planTimer = setTimeout(() => plan(q), PLAN_DEBOUNCE_MS);
});
els.q.form.addEventListener("submit", (e) => { e.preventDefault(); cancelTyping(); plan(els.q.value, { push: true }); });

// ---------------------------------------------------------------- angles: the switcher bar and the need_more picker

/**
 * The angle bar scrolls sideways. When angles sit off-screen, its wrapper gets `data-more-right` / `data-more-left`:
 * app.css fades that edge and shows the `›` (right) or `‹` (left) button. Checked on scroll, on resize (the builder
 * opening, a narrower window) and when fonts load; each paint observes the new bar. A shown button is in the Tab order;
 * a hidden one (display:none) is not. When the focused button hides because the row reached that end, focus moves to
 * the other button if it shows, else to the nearest angle (the last one for `›`, the first one for `‹`).
 */
function angleEdges() {
  const nav = els.head.querySelector(".angles");
  if (!nav) return;
  const wrap = nav.parentElement, end = nav.scrollWidth - nav.clientWidth;
  const focused = document.activeElement?.closest?.(".angles-more, .angles-prev");
  const had = focused && wrap.contains(focused) ? (focused.matches(".angles-more") ? "right" : "left") : "";
  wrap.toggleAttribute("data-more-left", nav.scrollLeft > 1);
  wrap.toggleAttribute("data-more-right", nav.scrollLeft < end - 1);
  if (!had || wrap.hasAttribute(`data-more-${had}`)) return;
  const other = had === "right" ? "left" : "right";
  const links = nav.querySelectorAll("a.angle");
  const next = wrap.hasAttribute(`data-more-${other}`) ? wrap.querySelector(other === "left" ? ".angles-prev" : ".angles-more")
    : links[had === "right" ? links.length - 1 : 0];
  next?.focus({ preventScroll: true });
}
const angleSize = new ResizeObserver(angleEdges);
function watchAngles() {
  angleSize.disconnect();
  const nav = els.head.querySelector(".angles");
  if (nav) { angleSize.observe(nav); if (nav.lastElementChild) angleSize.observe(nav.lastElementChild); }
}
document.fonts?.ready.then(angleEdges);
els.head.addEventListener("scroll", (e) => { if (e.target instanceof Element && e.target.matches(".angles")) angleEdges(); }, true);
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
els.head.addEventListener("click", (e) => {
  const btn = e.target.closest(".angles-more, .angles-prev");
  if (!btn) return;
  const nav = els.head.querySelector(".angles");
  const step = nav ? Math.max(120, nav.clientWidth * 0.7) : 0;
  nav?.scrollBy({ left: btn.matches(".angles-prev") ? -step : step, behavior: reducedMotion.matches ? "auto" : "smooth" });
});

/**
 * Show angle `i` of the current question in place (render.js switchAngle): POST its spec to /api/v1/view, and only when
 * the chart lands make it active and push `?q=&s=`, so Back returns to the previous angle. Until then the last good
 * chart, the active angle and the URL stay; on failure they stay and the error shows. A stale bar (render.js liveAngle)
 * does nothing: it never aborts the plan in flight. Keyboard focus follows to the angle's cell in the new bar.
 */
function pickAngle(i, link) {
  const angles = state.angles;
  if (!liveAngle(angles, i, state.q, els.q.value)) return;
  if (i === angles.active && state.view && !state.edited) return;
  cancelTyping();
  clearTimeout(viewTimer);
  const refocus = link === document.activeElement;
  const focusCell = () => {
    if (!refocus || (document.activeElement && document.activeElement !== document.body)) return;
    (els.head.querySelector(`a[data-angle-idx="${i}"]`) ?? els.blank.querySelector(`a[data-angle-idx="${i}"]`))?.focus();
  };
  link.setAttribute("aria-busy", "true");
  return switchAngle(angles, i, {
    begin: () => ++seq,
    current: (id) => id === seq && state.angles === angles,
    post: async (spec) => {
      viewCtrl?.abort();
      viewCtrl = new AbortController();
      busy(1);
      try { return await postView(spec, viewCtrl.signal); } finally { busy(-1); }
    },
    commit: (view, spec) => {
      Object.assign(state, { spec, edited: false, error: null });
      setView(view, { push: true });
      focusCell();
    },
    fail: (message) => { state.error = message; paint(); focusCell(); },
    box: () => els.q.value,
  }).finally(() => link.removeAttribute("aria-busy"));
}

// Only a plain left click switches in place. Middle, Cmd/Ctrl/Shift/Alt and right clicks keep the link's own behaviour
// (new tab, new window, menu), and without JavaScript the links simply navigate.
for (const el of [els.head, els.blank]) el.addEventListener("click", (e) => {
  const link = e.target.closest("a[data-angle-idx]");
  if (!link || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  if (link.getAttribute("aria-disabled") !== "true") pickAngle(Number(link.dataset.angleIdx), link);
});

// ---------------------------------------------------------------- home: highlights and the typing demo

// The home page plays the demo only in the idle state. Tab or → takes the query on show and plans it at once.
const demo = typingDemo(els.q, {
  canRun: () => document.body.dataset.status === "idle",
  take: (q) => { els.q.value = q; cancelTyping(); plan(q, { push: true }); },
});

/** GET the twelve build-backed home cards once. */
async function loadHighlights() {
  try {
    const response = await fetch("/api/v1/highlights");
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}
if (!state.highlights) loadHighlights().then((h) => { state.highlights = h; if (document.body.dataset.status === "idle") paint(); });
// The centre card points at the search: a click on it (or Enter / Space on its button) focuses the box.
els.blank.addEventListener("click", (e) => { if (e.target.closest("[data-focus-q]")) els.q.focus(); });

// ---------------------------------------------------------------- builder edits → view

/** POST a spec to /api/v1/view; the view, or an Error with the server's message. */
async function postView(spec, signal) {
  const r = await fetch("/api/v1/view", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(spec), signal });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) {
    const d = body.details?.[0];
    throw new Error(`${body.error ?? `view failed (${r.status})`}${d ? `: ${d.path?.join(".") ?? ""} ${d.message}` : ""}`);
  }
  return body;
}

/**
 * POST state.spec and show the view (`kind` "plan" when it finishes a plan, so the status still says "Searching…"). `restore.angles` (Back/Forward) are the angles of the entry being restored: they
 * become active only when its view lands. On failure the previous bar stays, disabled if it belongs to another question.
 */
async function runView(id = ++seq, restore, kind = "view") {
  viewCtrl?.abort();
  viewCtrl = new AbortController();
  busy(1, kind);
  let body;
  try {
    body = await postView(state.spec, viewCtrl.signal);
  } catch (e) {
    if (e.name === "AbortError" || id !== seq) return;
    state.error = e.message; // the last good chart stays; the error shows in the header band
    if (restore && state.angles && normQ(state.angles.q) !== normQ(state.q)) retireAngles();
    return paint();
  } finally { busy(-1, kind); }
  if (id !== seq) return;
  state.error = null;
  if (restore) state.angles = restore.angles;
  setView(body);
}

function onSpec(spec) {
  planCtrl?.abort();
  cancelTyping();
  // The edit drops the typed draft: the box goes back to the chart's question, so the restored bar is live (liveAngle).
  els.q.value = state.q;
  state.spec = spec;
  state.edited = true;
  state.pending = true;
  // The edit keeps the angles of the entry it edits. While a Back/Forward restore is pending (`ahead`), that entry's
  // angles win: `state.angles` (or angles retired by typing) still belong to the previous screen. Otherwise the
  // question's angles, live or retired by typing. The history entry, the resume record and the queued view all carry
  // them, so the edited chart lands with its angle bar.
  const restore = { angles: ahead ? ahead.restore.angles : (state.angles ?? retired ?? null) };
  history.pushState(restore.angles ? { angles: restore.angles } : null, "", url());
  ahead = { restore };
  clearTimeout(viewTimer);
  const id = ++seq;
  viewTimer = setTimeout(() => runView(id, restore), 200);
}

const builder = initBuilder({ el: els.builder, getState: () => state, onSpec });

function setBuilder(open, focus = true) {
  els.builder.hidden = !open;
  els.toggle.setAttribute("aria-expanded", String(open));
  document.body.classList.toggle("builder-open", open);
  if (open) builder.render().then(() => focus && $("builder-title")?.focus());
  else if (focus) els.toggle.focus();
}
els.toggle.addEventListener("click", () => setBuilder(els.builder.hidden));
els.builder.addEventListener("builder-close", () => setBuilder(false));
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !els.builder.hidden) setBuilder(false, document.activeElement !== els.q); });

/**
 * Back/forward: an entry with `s` re-runs exactly that spec (no planner); one with only `q` plans again. A queued
 * builder edit or plan is cancelled at once. The entry's angles become active only when its view lands.
 */
window.addEventListener("popstate", () => {
  cancelTyping();
  retired = null;
  settledQ = ahead = null;
  clearTimeout(viewTimer);
  planCtrl?.abort();
  const p = new URLSearchParams(location.search);
  const s = p.get("s");
  els.q.value = p.get("q") ?? "";
  state.q = els.q.value;
  const angles = history.state?.angles ?? null;
  if (!s) { state.plan = null; return plan(els.q.value); }
  const id = ++seq;
  viewCtrl?.abort();
  try { state.spec = decodeSpec(s); } catch {
    state.error = "The chart link is damaged.";
    if (state.angles && normQ(state.angles.q) !== normQ(state.q)) retireAngles();
    return paint();
  }
  state.plan = null; // the planner's steps and alternatives belonged to another entry
  state.edited = true;
  state.pending = false;
  ahead = { restore: { angles } };
  runView(id, ahead.restore);
});

// ---------------------------------------------------------------- detail popovers (Table, Notes, Download, Cite, API), copy

let openTab = null; // key of the open popover, or null

/** Place the open popover above its button: centred on it, clamped to the window, caret pointing at the button. */
function placePopover() {
  if (!openTab) return;
  const btn = els.rail.querySelector(`[data-tab="${openTab}"]`), panel = els.panels[openTab];
  const b = btn.getBoundingClientRect();
  panel.style.setProperty("--pop-x", `${b.left + b.width / 2}px`);
  panel.style.setProperty("--pop-bottom", `${innerHeight - b.top + 8}px`);
  // The Table popover is as wide as its table: measure it (with no clamp applied) so centring and the window clamp use
  // its real width. On phones every popover is a full-width sheet, so there is nothing to measure.
  if (openTab === "table" && innerWidth > 900) {
    panel.style.removeProperty("--pop-w");
    panel.style.setProperty("--pop-w", `${panel.getBoundingClientRect().width}px`);
  }
  // The × sits just left of the body's scrollbar (0 when it has none, or when scrollbars overlay).
  const body = panel.querySelector(".panel-body");
  panel.style.setProperty("--sb", `${body.offsetWidth - body.clientWidth}px`);
  const p = panel.getBoundingClientRect();
  panel.style.setProperty("--caret-x", `${Math.min(Math.max(b.left + b.width / 2 - p.left, 14), p.width - 14)}px`);
}

/** Open the popover for `tab`, or close the open one (`tab` null). One at a time; focus moves in, and back to its button. */
function setPopover(tab, { focus = true } = {}) {
  const was = openTab;
  if (was === tab) return;
  if (was) {
    els.panels[was].classList.remove("open");
    els.rail.querySelector(`[data-tab="${was}"]`).setAttribute("aria-expanded", "false");
  }
  openTab = tab;
  // The open popover is part of what is shown, so the hash names it (no new history entry; Back still steps charts).
  const hash = tab ? `#p-${tab}` : "";
  if (location.hash !== hash) history.replaceState(history.state, "", location.pathname + location.search + hash);
  if (!tab) { if (focus && was) els.rail.querySelector(`[data-tab="${was}"]`).focus({ preventScroll: true }); return; }
  const panel = els.panels[tab];
  panel.classList.add("open");
  els.rail.querySelector(`[data-tab="${tab}"]`).setAttribute("aria-expanded", "true");
  placePopover();
  panel.querySelector(".panel-body").scrollTop = 0;
  if (focus) panel.focus({ preventScroll: true });
}

els.rail.addEventListener("click", (e) => {
  const tab = e.target.closest("[data-tab]");
  if (!tab) return;
  e.preventDefault();
  setPopover(openTab === tab.dataset.tab ? null : tab.dataset.tab);
});

document.addEventListener("click", (e) => {
  if (!openTab) return;
  if (e.target.closest("[data-close]")) { e.preventDefault(); return setPopover(null); }
  // Outside click closes; clicks on the open popover or on the rail (handled above) do not.
  if (!e.target.closest(".panel.open, #rail")) setPopover(null, { focus: false });
});

document.addEventListener("keydown", (e) => {
  if (!openTab) return;
  if (e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); return setPopover(null); }
  if (e.key !== "Tab") return;
  // Keep Tab inside the popover: wrap from the last focusable to the first and back.
  const panel = els.panels[openTab];
  const items = [...panel.querySelectorAll("a[href], button:not([disabled]), input, select, textarea, [tabindex]:not([tabindex='-1'])")].filter((x) => x.offsetParent !== null);
  if (!items.length) { e.preventDefault(); return; }
  const first = items[0], last = items[items.length - 1];
  if (e.shiftKey && (document.activeElement === first || document.activeElement === panel)) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}, true);

addEventListener("resize", placePopover);

/** `#p-<tab>` opens that popover; any other hash closes it. Old links keep working. */
function openFromHash() {
  const tab = location.hash.match(/^#p-(table|notes|download|cite|api)$/)?.[1];
  if (tab && document.body.dataset.status === "ok") setPopover(tab);
  else if (!tab && openTab) setPopover(null, { focus: false });
}
addEventListener("hashchange", openFromHash);

document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-copy]");
  if (!b) return;
  try { await navigator.clipboard.writeText(b.dataset.copy); flashLabel(b, "Copied"); }
  catch { flashLabel(b, "Failed"); }
});

// ---------------------------------------------------------------- Screenshot (PNG) and Share (link)

/** "Gas vs Food by province, % change over 1 year" → "gas-vs-food-by-province-change-over-1-year.png". */
const pngName = (title) => `${(title.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80) || "chart")}.png`;

/**
 * The action buttons never change size. Each label becomes a stack of every state's word in one grid cell, so the
 * button is as wide as its widest word from the first paint; only the visible word changes ("Copied", "Saved",
 * "Failed"), for 1.5 s, then the idle word returns.
 */
function stableLabel(btn, states) {
  const label = [...btn.childNodes].find((n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim());
  if (!label) return;
  const idle = label.textContent.trim();
  const stack = document.createElement("span");
  stack.className = "act-label";
  stack.setAttribute("aria-live", "polite"); // the flashed word is announced, as the old status line was
  stack.innerHTML = [idle, ...states].map((w, i) => `<span${i ? ` hidden` : ""}>${w}</span>`).join("");
  label.replaceWith(stack);
  // Phones show icons only: a flash swaps the icon for a check (done) or a cross (failed), never a word.
  btn.querySelector("svg").insertAdjacentHTML("afterend", '<svg class="act-ok" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3.5 3.5L13 4.5"/></svg>'
    + '<svg class="act-fail" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>');
}
function flashLabel(btn, text) {
  const words = [...btn.querySelectorAll(".act-label > span")];
  if (!words.length) return;
  clearTimeout(btn.flashTimer);
  for (const w of words) w.hidden = w.textContent !== text;
  btn.dataset.flash = text === "Failed" ? "fail" : "ok"; // phones swap the icon (their actions have no words)
  btn.flashTimer = setTimeout(() => { words.forEach((w, i) => { w.hidden = i > 0; }); delete btn.dataset.flash; }, 1500);
}

/** Download the PNG (the fallback when the clipboard cannot take an image). */
function savePng(blob, title) {
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: pngName(title) });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

/**
 * Screenshot: copy the API export PNG (the fixed 1600×900 layout at 2×) to the clipboard. ClipboardItem gets the Promise, not an awaited Blob,
 * so Safari keeps the click's user activation while the PNG renders. No ClipboardItem, an insecure context or a
 * refused write (permission, browser policy): the same PNG is downloaded instead, and the button says "Saved".
 * The status line repeats the outcome, because on phones the button shows only its icon.
 */
const pngBtn = $("act-png"), shareBtn = $("act-share");
pngBtn.title = "Copy a PNG of this chart to the clipboard";
stableLabel(pngBtn, ["Copied", "Saved", "Failed"]);
stableLabel(shareBtn, ["Copied", "Failed"]);
pngBtn.addEventListener("click", async () => {
  if (!state.view) return;
  const view = state.view;
  pngBtn.disabled = true;
  const png = fetch("/api/v1/view.png", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(screenshotSpec(view)) })
    .then(async (response) => {
      if (!response.ok) throw new Error((await response.json()).error || "Image export failed");
      return response.blob();
    });
  png.catch(() => {}); // awaited below; this only keeps an early rejection from being reported as unhandled
  try {
    let copied = false;
    // Any refusal falls back to the download. If the PNG itself failed, `await png` below throws its real error.
    if (window.ClipboardItem && window.isSecureContext && navigator.clipboard?.write) {
      try { await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]); copied = true; } catch {}
    }
    if (!copied) savePng(await png, view.title);
    flashLabel(pngBtn, copied ? "Copied" : "Saved");
  } catch (err) { flashLabel(pngBtn, "Failed"); console.error("Screenshot failed", err); }
  finally { pngBtn.disabled = false; }
});

/** The published link keeps the current path, query and open popover, not the request host. */
function publicLink() {
  const here = new URL(location.href);
  here.searchParams.delete("origin");
  const hash = here.hash.startsWith("#p-") ? here.hash : "";
  return `${PUBLIC_ORIGIN}${here.pathname}${here.search}${hash}`;
}

shareBtn.addEventListener("click", async () => {
  const link = publicLink();
  // Phones and tablets: the system share sheet. Desktops: the clipboard.
  if (navigator.share && matchMedia("(pointer: coarse)").matches) {
    try { await navigator.share({ title: state.view?.title ?? document.title, url: link }); return; }
    catch (err) { if (err.name === "AbortError") return; } // closed the sheet; fall back to copying otherwise
  }
  try { await navigator.clipboard.writeText(link); flashLabel(shareBtn, "Copied"); }
  catch { flashLabel(shareBtn, "Failed"); }
});

// Highcharts follows the plot area.
const relayout = new ResizeObserver(() => { window.Highcharts?.charts.forEach((c) => c?.reflow()); });
relayout.observe(els.chart.parentElement);

paint();
// A server-rendered answer (a shared ?q=&s= link, need_more, no_match) is settled: typing and undoing never re-plans it.
if (["ok", "need_more", "no_match"].includes(document.body.dataset.status)) settledQ = state.q;
// Make the link in the bar exact from the first paint: a `q`-only URL gets the resolved `s` (no new history entry).
if (state.view || state.angles) history.replaceState(hist(), "", url());
openFromHash();
// Focus the question box on load, without scrolling. Skip it when the URL hash opens a panel, when focus is already
// elsewhere, and on the home page with an empty box: there the placeholder plays the typing demo, which focus stops.
const home = document.body.dataset.status === "idle" && !els.q.value;
if (!home && !location.hash && (document.activeElement === document.body || !document.activeElement)) {
  els.q.focus({ preventScroll: true });
  els.q.setSelectionRange(els.q.value.length, els.q.value.length);
}

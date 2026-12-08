// Types for the parts of render.js that pages.ts uses on the server.
import type { PlanResult, ViewResult, ViewSpec } from "../src/spec.ts";
import type { Highlights } from "../src/highlights.ts";

/** The question's verified readings; `active` is the index on screen (-1: none picked yet). */
export interface Angles { q: string; items: { label: string | null; spec: ViewSpec }[]; active: number }
export interface RenderState { q: string; plan: PlanResult | null; spec: ViewSpec | null; view: ViewResult | null; error: string | null; highlights?: Highlights | null; angles?: Angles | null }
export interface Parts {
  status: "idle" | "need_more" | "no_match" | "ok" | "error";
  head: string; blank: string; table: string; notes: string; download: string; cite: string; api: string;
  counts: { notes: number; cite: number };
}
export function parts(state: RenderState): Parts;
export function planAngles(plan: PlanResult | null, view?: ViewResult | null): Angles | null;
/** The angle a click names, or null when the bar belongs to another question than `q` (or the text in the box). */
/** A question as compared: trimmed, inner whitespace collapsed. */
export function normQ(s: unknown): string;
export function liveAngle(angles: Angles | null | undefined, i: number, q: string, box?: string | null): Angles["items"][number] | null;
/** Fetch the angle's view first; move `active` and commit only on success. */
export function switchAngle<V>(angles: Angles | null | undefined, i: number, deps: {
  post: (spec: ViewSpec) => Promise<V>; begin: () => number; current: (id: number) => boolean;
  commit: (view: V, spec: ViewSpec) => void; fail: (message: string) => void;
  /** The search box text; once it differs from `angles.q` the answer is dropped. */
  box?: () => string;
}): Promise<"ok" | "failed" | "dropped" | "stale">;
export function specHref(q: string, spec: ViewSpec): string;
export function sanitizeNote(input: unknown): string;
export function statcanZipUrl(pid: string): string;
/** Finest period spacing in a chart; used to avoid day labels on monthly and quarterly views. */
export function grainOf(view: Pick<ViewResult, "x" | "series">): "category" | "day" | "week" | "month" | "quarter" | "half" | "year";
/** Human-readable span used by the chart footer and subtitle. */
export function periodText(view: Pick<ViewResult, "period" | "sources" | "x" | "series">): string;
/** A period as people read it, at one grain: "Aug 2026", "Q2 2026", "1 Jul 2026". */
export function periodLabel(ref: string, start: string, grain: string): string;

/**
 * Minimal OpenAI Chat Completions client for the planner: strict JSON-schema output, a hard timeout, and token/cost
 * accounting. The key comes from OPENAI_API_KEY and is never logged. No SDK dependency.
 */

export interface LlmUsage {
  model: string; input: number; cached: number; output: number; usd: number; ms: number;
  /** Which step made the call (intent, pick, members). */
  label?: string;
  /** performance.now() at request start and end (the engine turns them into offsets from the query start). */
  start?: number; end?: number;
}

export interface LlmCall<T> { value: T; usage: LlmUsage }

/** USD per 1M tokens: [input, cached input, output]. A model without its own entry is costed at its longest matching prefix
 * (gpt-5.4-mini -> gpt-5 list price): an estimate, not a verified price. */
const PRICES: Record<string, [number, number, number]> = {
  "gpt-4.1-mini": [0.4, 0.1, 1.6],
  "gpt-4.1-nano": [0.1, 0.025, 0.4],
  "gpt-4.1": [2, 0.5, 8],
  "gpt-4o-mini": [0.15, 0.075, 0.6],
  "gpt-5-mini": [0.25, 0.025, 2],
  "gpt-5-nano": [0.05, 0.005, 0.4],
  "gpt-5": [1.25, 0.125, 10],
  // U2B bake-off: fast OSS providers (list prices, USD per 1M tokens; checked Dec 2026, estimates).
  "groq:openai/gpt-oss-20b": [0.075, 0.0375, 0.3],
  "groq:openai/gpt-oss-120b": [0.15, 0.075, 0.6],
  "groq:qwen/qwen3.8-27b": [0.29, 0.29, 0.59],
  "cerebras:gpt-oss-120b": [0.25, 0.25, 0.69],
  "cerebras:qwen-3.8-27b": [0.4, 0.4, 0.8],
};

export function price(model: string, input: number, cached: number, output: number): number {
  const key = Object.keys(PRICES).sort((a, b) => b.length - a.length).find((k) => model.startsWith(k));
  const p = key ? PRICES[key] : PRICES["gpt-4.1-mini"];
  if (!key && /^(groq|cerebras):/.test(model)) return ((input) * 0.15 + output * 0.6) / 1e6;
  return ((input - cached) * p[0] + cached * p[1] + output * p[2]) / 1e6;
}

/** U2B: true when any chat provider is configured (OpenAI, or Groq / Cerebras via "groq:" / "cerebras:" model prefixes). */
export const hasOpenAi = () => Boolean(process.env.OPENAI_API_KEY || process.env.GROQ_API_KEY || process.env.CEREBRAS_API_KEY);

/** "groq:openai/gpt-oss-20b" -> Groq endpoint; "cerebras:gpt-oss-120b" -> Cerebras; anything else -> OpenAI. */
export function provider(model: string): { url: string; key: string | undefined; model: string; name: string } {
  const m = /^(groq|cerebras):(.+)$/.exec(model);
  if (m?.[1] === "groq") return { name: "groq", url: "https://api.groq.com/openai/v1", key: process.env.GROQ_API_KEY, model: m[2] };
  if (m?.[1] === "cerebras") return { name: "cerebras", url: "https://api.cerebras.ai/v1", key: process.env.CEREBRAS_API_KEY, model: m[2] };
  return { name: "openai", url: process.env.OPENAI_BASE_URL || "https://api.openai.com/v1", key: process.env.OPENAI_API_KEY, model };
}

/** Dev benchmark (AKI-123): gpt-5.4-mini with reasoning "none" beat gpt-4.1-mini, gpt-4o-mini and gpt-5-nano on quality and latency. */
export const DEFAULT_MODEL = "gpt-5.4-mini";

/** gpt-5.1 and later accept reasoning "none" (no reasoning tokens); gpt-5 / o-series take "minimal" at the lowest. */
export function reasoningEffort(model: string): string {
  return process.env.STATCAN_REASONING_EFFORT || (/^gpt-5\.\d/.test(model) ? "none" : "minimal");
}

export const MODELS = {
  get intent() { return process.env.STATCAN_INTENT_MODEL || (process.env.CEREBRAS_API_KEY ? BIND_DEFAULT : DEFAULT_MODEL); },
  get picker() { return process.env.STATCAN_PICKER_MODEL || DEFAULT_MODEL; },
  get members() { return process.env.STATCAN_MEMBERS_MODEL || (process.env.CEREBRAS_API_KEY ? BIND_DEFAULT : DEFAULT_MODEL); },
  /** U2E: the one pick_and_bind call. Cerebras gpt-oss-120b (low reasoning) when its key is set, else OpenAI. */
  get bind() { return process.env.STATCAN_BIND_MODEL || (process.env.CEREBRAS_API_KEY ? BIND_DEFAULT : DEFAULT_MODEL); },
};
export const BIND_DEFAULT = "cerebras:gpt-oss-120b";

/** A model call failed. The message is a fixed code (upstream_http_401, upstream_timeout, ...): the upstream response
 * body can echo request details (even a masked key), so it is never kept, logged, or sent to API callers. */
export class LlmError extends Error {
  readonly usage?: LlmUsage;
  readonly code: string;
  constructor(code: string, usage?: LlmUsage) { super(code); this.code = code; this.usage = usage; }
}

/** The public form of any model-call error: a fixed code, never upstream text. */
export function llmErrorCode(e: unknown): string {
  if (e instanceof LlmError) return e.code;
  const name = (e as { name?: string } | null)?.name;
  if (name === "TimeoutError") return "upstream_timeout";
  if (name === "AbortError") return "upstream_aborted";
  return "upstream_error";
}

export async function chatJson<T>(opts: {
  model: string; system: string; user: string; schemaName: string; schema: Record<string, unknown>;
  timeoutMs?: number; signal?: AbortSignal; maxTokens?: number; label?: string;
}): Promise<LlmCall<T>> {
  const pv = provider(opts.model);
  const key = pv.key;
  if (!key) throw new LlmError(`${pv.name}_key_missing`);
  const t = performance.now();
  const reasoning = /^(gpt-5|o\d)/.test(pv.model);
  const oss = pv.name !== "openai";
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? 6000);
  const body: Record<string, unknown> = {
    model: pv.model,
    messages: [{ role: "system", content: opts.system }, { role: "user", content: opts.user }],
    response_format: { type: "json_schema", json_schema: { name: opts.schemaName, strict: true, schema: opts.schema } },
    ...(oss ? { temperature: 0, max_completion_tokens: (opts.maxTokens ?? 800) + 700,
      ...(/gpt-oss/.test(pv.model) ? { reasoning_effort: process.env.STATCAN_OSS_REASONING || "low" } : {}) }
      : reasoning ? { reasoning_effort: reasoningEffort(opts.model), // reasoning tokens count toward the cap
      max_completion_tokens: (opts.maxTokens ?? 800) + (reasoningEffort(opts.model) === "none" ? 0 : 1500) }
      : { temperature: 0, seed: 7, max_tokens: opts.maxTokens ?? 800 }), // seed: best-effort repeatable answers
  };
  let res: Response;
  try {
    res = await fetch(`${pv.url}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
    });
  } catch (e) {
    if (opts.signal?.aborted) throw e;
    throw new LlmError(llmErrorCode(e));
  }
  const json = await res.json().catch(() => ({})) as {
    choices?: { message?: { content?: string; refusal?: string } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
  };
  const input = json.usage?.prompt_tokens ?? 0;
  const cached = json.usage?.prompt_tokens_details?.cached_tokens ?? 0;
  const output = json.usage?.completion_tokens ?? 0;
  const usage: LlmUsage = { model: opts.model, input, cached, output, usd: price(opts.model, input, cached, output),
    ms: performance.now() - t, label: opts.label, start: t, end: performance.now() };
  // Only the status code leaves this function: the body's error text is dropped.
  if (!res.ok) throw new LlmError(`upstream_http_${res.status}`, usage);
  const content = json.choices?.[0]?.message?.content;
  if (!content) throw new LlmError(json.choices?.[0]?.message?.refusal ? "upstream_refused" : "upstream_empty", usage);
  try {
    return { value: JSON.parse(content) as T, usage };
  } catch {
    throw new LlmError("upstream_bad_json", usage);
  }
}

/** Sum usages for reporting. */
export function totalUsage(list: LlmUsage[]): { input: number; cached: number; output: number; usd: number } {
  return list.reduce((a, u) => ({ input: a.input + u.input, cached: a.cached + u.cached, output: a.output + u.output, usd: a.usd + u.usd }),
    { input: 0, cached: 0, output: 0, usd: 0 });
}

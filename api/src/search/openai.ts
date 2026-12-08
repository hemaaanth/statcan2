/**
 * Minimal OpenAI Chat Completions client for the planner: strict JSON-schema output, a hard timeout, and token/cost
 * accounting. The key comes from OPENAI_API_KEY and is never logged. No SDK dependency.
 */

export interface LlmUsage { model: string; input: number; cached: number; output: number; usd: number; ms: number }

export interface LlmCall<T> { value: T; usage: LlmUsage }

/** USD per 1M tokens: [input, cached input, output]. */
const PRICES: Record<string, [number, number, number]> = {
  "gpt-4.1-mini": [0.4, 0.1, 1.6],
  "gpt-4.1-nano": [0.1, 0.025, 0.4],
  "gpt-4.1": [2, 0.5, 8],
  "gpt-5-mini": [0.25, 0.025, 2],
  "gpt-5-nano": [0.05, 0.005, 0.4],
  "gpt-5": [1.25, 0.125, 10],
};

export function price(model: string, input: number, cached: number, output: number): number {
  const key = Object.keys(PRICES).sort((a, b) => b.length - a.length).find((k) => model.startsWith(k));
  const p = key ? PRICES[key] : PRICES["gpt-4.1-mini"];
  return ((input - cached) * p[0] + cached * p[1] + output * p[2]) / 1e6;
}

export const hasOpenAi = () => Boolean(process.env.OPENAI_API_KEY);

export const MODELS = {
  get intent() { return process.env.STATCAN_INTENT_MODEL || "gpt-4.1-mini"; },
  get picker() { return process.env.STATCAN_PICKER_MODEL || "gpt-4.1-mini"; },
  get members() { return process.env.STATCAN_MEMBERS_MODEL || "gpt-4.1-mini"; },
};

export class LlmError extends Error {
  readonly usage?: LlmUsage;
  constructor(message: string, usage?: LlmUsage) { super(message); this.usage = usage; }
}

export async function chatJson<T>(opts: {
  model: string; system: string; user: string; schemaName: string; schema: Record<string, unknown>;
  timeoutMs?: number; signal?: AbortSignal; maxTokens?: number;
}): Promise<LlmCall<T>> {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new LlmError("OPENAI_API_KEY is not set");
  const t = performance.now();
  const reasoning = /^(gpt-5|o\d)/.test(opts.model);
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? 6000);
  const body: Record<string, unknown> = {
    model: opts.model,
    messages: [{ role: "system", content: opts.system }, { role: "user", content: opts.user }],
    response_format: { type: "json_schema", json_schema: { name: opts.schemaName, strict: true, schema: opts.schema } },
    ...(reasoning ? { reasoning_effort: process.env.STATCAN_REASONING_EFFORT || "minimal", max_completion_tokens: opts.maxTokens ?? 4000 }
      : { temperature: 0, seed: 7, max_tokens: opts.maxTokens ?? 800 }), // seed: best-effort repeatable answers
  };
  const res = await fetch(`${process.env.OPENAI_BASE_URL || "https://api.openai.com/v1"}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
  });
  const json = await res.json().catch(() => ({})) as {
    choices?: { message?: { content?: string; refusal?: string } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
    error?: { message?: string };
  };
  const input = json.usage?.prompt_tokens ?? 0;
  const cached = json.usage?.prompt_tokens_details?.cached_tokens ?? 0;
  const output = json.usage?.completion_tokens ?? 0;
  const usage: LlmUsage = { model: opts.model, input, cached, output, usd: price(opts.model, input, cached, output), ms: performance.now() - t };
  if (!res.ok) throw new LlmError(`OpenAI HTTP ${res.status}: ${String(json.error?.message ?? "").slice(0, 200)}`, usage);
  const content = json.choices?.[0]?.message?.content;
  if (!content) throw new LlmError(json.choices?.[0]?.message?.refusal ? "model refused" : "empty model output", usage);
  try {
    return { value: JSON.parse(content) as T, usage };
  } catch {
    throw new LlmError("model output is not JSON", usage);
  }
}

/** Sum usages for reporting. */
export function totalUsage(list: LlmUsage[]): { input: number; cached: number; output: number; usd: number } {
  return list.reduce((a, u) => ({ input: a.input + u.input, cached: a.cached + u.cached, output: a.output + u.output, usd: a.usd + u.usd }),
    { input: 0, cached: 0, output: 0, usd: 0 });
}

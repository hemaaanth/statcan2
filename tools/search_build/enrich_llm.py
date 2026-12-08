"""Step 1a (one-time LLM part): plain-English aliases and "not_for" scope notes for every table card.

Model: gpt-4.1-mini (strict JSON schema), 12 cards per call, cached per batch in build/llm_cache/ (re-runs are free).
The key comes from OPENAI_API_KEY (or the STATCAN_ENV_FILE dotenv) into memory only; it is never printed or written.
No benchmark query text is ever sent. Used by update.py (new or changed tables only).
"""
import asyncio, hashlib, json, os, sys, time
import httpx

BASE = "."  # update.py sets this to the live folder (llm_cache/ lives there)
MODEL = "gpt-4.1-mini"
PRICE = (0.4, 0.1, 1.6)  # USD per 1M: input, cached input, output
BATCH = 12


def load_key():
    """OPENAI_API_KEY from the environment, else from the dotenv file named by STATCAN_ENV_FILE. Never printed."""
    if os.environ.get("OPENAI_API_KEY"):
        return os.environ["OPENAI_API_KEY"]
    env = os.environ.get("STATCAN_ENV_FILE")
    if env and os.path.exists(env):
        for line in open(env):
            k, _, v = line.strip().partition("=")
            if k == "OPENAI_API_KEY":
                return v.strip().strip('"').strip("'")
    raise SystemExit("OPENAI_API_KEY missing (set it, or STATCAN_ENV_FILE)")


SYSTEM = """You write search metadata for Statistics Canada data tables. For EACH table card return:
- aliases: 6 to 10 short plain-English phrases or questions a member of the public would type when THIS table is the right answer.
  Use everyday words, common names, abbreviations and synonyms (e.g. "how much do nurses make", "milk price", "nhpi", "car thefts").
  Only describe what the table actually publishes (its measure, its categories). No years. No place names unless the table is about one place.
- not_for: 0 to 3 short phrases for nearby questions where this table is NOT the best answer because it is a narrow subset
  (one program, one sector or account, court cases, one survey population, a special/occasional survey, discontinued data),
  naming the broader thing people usually want instead (e.g. "total greenhouse gas emissions by province").
  Use [] for broad headline tables.
Return JSON {"cards":[{"pid":..., "aliases":[...], "not_for":[...]}]} with one entry per input card, same pids."""

SCHEMA = {
    "type": "object", "additionalProperties": False, "required": ["cards"],
    "properties": {"cards": {"type": "array", "items": {
        "type": "object", "additionalProperties": False, "required": ["pid", "aliases", "not_for"],
        "properties": {"pid": {"type": "string"}, "aliases": {"type": "array", "items": {"type": "string"}},
                       "not_for": {"type": "array", "items": {"type": "string"}}}}}},
}


def card_prompt(c):
    dims = "; ".join(f"{d['dim']}: {', '.join(l[:60] for l in d['labels'][:8])}" for d in c["top_members"][:5])
    status = "discontinued" if c["tier"] == "historical_archived" else c["tier"]
    return (f"[{c['pid']}] {c['title']} | survey: {c['survey'][:120]} | subject: {c['subjects'][:60]} | {c['frequency']} "
            f"{c['period_min'][:4]}-{c['period_max'][:4]} | units: {','.join(c['unit_families'])} | geo: {','.join(c['geo_levels'][:3])} "
            f"| scope: {status} | {dims[:700]}")


def cache_path(batch):
    """Content-addressed cache file for one batch (same model, prompt and cards -> same file)."""
    body_user = "\n".join(card_prompt(c) for c in batch)
    return f"{BASE}/llm_cache/{hashlib.sha256((MODEL + SYSTEM + body_user).encode()).hexdigest()[:20]}.json"


async def call(client, key, batch, sem, stats):
    body_user = "\n".join(card_prompt(c) for c in batch)
    path = cache_path(batch)
    if os.path.exists(path):
        stats["cached_batches"] += 1
        return {**json.load(open(path)), "from_cache": True}
    async with sem:
        for attempt in range(4):
            try:
                r = await client.post("https://api.openai.com/v1/chat/completions", headers={"authorization": f"Bearer {key}"}, json={
                    "model": MODEL, "temperature": 0, "seed": 7, "max_tokens": 2600,
                    "messages": [{"role": "system", "content": SYSTEM}, {"role": "user", "content": body_user}],
                    "response_format": {"type": "json_schema", "json_schema": {"name": "cards", "strict": True, "schema": SCHEMA}}},
                    timeout=90)
                if r.status_code in (429, 500, 502, 503):
                    await asyncio.sleep(2 + 4 * attempt); continue
                j = r.json()
                if r.status_code != 200:
                    stats["errors"] += 1; print("HTTP", r.status_code, str(j.get("error", {}).get("message", ""))[:120], file=sys.stderr); return None
                u = j.get("usage", {})
                out = {"cards": json.loads(j["choices"][0]["message"]["content"])["cards"],
                       "usage": {"in": u.get("prompt_tokens", 0), "cached": (u.get("prompt_tokens_details") or {}).get("cached_tokens", 0),
                                 "out": u.get("completion_tokens", 0)}}
                json.dump(out, open(path, "w"))
                return out
            except (httpx.HTTPError, json.JSONDecodeError, KeyError) as e:
                await asyncio.sleep(2 + 4 * attempt)
        stats["errors"] += 1
        return None


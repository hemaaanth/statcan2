"""Search build: zero-maintenance update (U2D design, ported to the repo in U2E): run after each Statistics Canada catalog sync (daily). No hand lists, no retraining.

Steps (all local except step 3):
  1. cards      build_cards.build() over the given catalog (new tables appear, retired ones drop out, dates move).
  2. diff       sha256 per table over STABLE fields only (title, survey, subjects, frequency, units, geography levels,
                top members, tier). Data releases move period_max only, so they do NOT trigger any LLM work.
  3. enrich     LLM aliases/not_for for new or changed tables only (12 cards per call). Unchanged tables keep theirs.
                Batches found in the content-addressed cache cost $0 and are NOT counted in the cost total.
  4. assemble   card_text for every table (local).
  5. vectors    re-embed only tables whose embed text changed (local bge-small, $0); drop retired ones.
  6. coords     coord_index.tsv full rebuild from the SAME --catalog (local, $0).
  7. acronyms   acronyms.json from titles, survey names and frequent member labels (local, $0).
  8. check      every output covers exactly the catalog's tables.
  9. cutover    outputs are written to live/gen_<ts>/, then live/current (a symlink) is swapped to it with one atomic
                rename. The engine reads live/current at start; a running engine keeps the generation it opened.
                The previous generation is kept for rollback; older ones are pruned.
--dry-run reads only: it builds the cards in memory, diffs, counts LLM batches (cache hits vs misses) and writes ZERO files.
Usage: update.py --catalog catalog.duckdb --live DIR [--seed DIR] [--simulate-changed N] [--keep N] [--dry-run]
Env: STATCAN_EMBED_MODEL_DIR (bge-small ONNX), OPENAI_API_KEY or STATCAN_ENV_FILE (only when tables changed).
"""
import asyncio, datetime, hashlib, json, os, random, shutil, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
ENGINE = os.path.join(os.path.dirname(os.path.dirname(HERE)), "api")  # repo/api (embedder + vector format)
NODE_ENV = {**os.environ, "STATCAN_EMBED_THREADS": os.environ.get("STATCAN_EMBED_THREADS", "2"), "NODE_PATH": f"{ENGINE}/node_modules"}
sys.dont_write_bytecode = True  # --dry-run writes zero files, __pycache__ included
sys.path.insert(0, HERE)
import assemble  # noqa: E402
import build_cards  # noqa: E402
import enrich_llm  # noqa: E402

VEC = "table-vectors-enriched-bge-small.f16"


def stable_sha(c):
    keep = {k: c.get(k) for k in ("title", "survey", "subjects", "frequency", "unit_families", "tier")}
    keep["geo"] = (c.get("geo_levels") or [])[:3]
    keep["top"] = [(d["dim"], d["labels"][:8]) for d in c["top_members"][:5]]
    return hashlib.sha256(json.dumps(keep, sort_keys=True, ensure_ascii=False).encode()).hexdigest()[:16]


def write_jsonl(path, rows):
    with open(path, "w") as f:
        for x in rows: f.write(json.dumps(x, ensure_ascii=False) + "\n")


def batches_of(cards):
    return [cards[i:i + enrich_llm.BATCH] for i in range(0, len(cards), enrich_llm.BATCH)]


async def enrich(cards):
    batches = batches_of(cards)
    stats = {"cached_batches": 0, "errors": 0}
    key = enrich_llm.load_key()  # in memory only, never printed
    sem = asyncio.Semaphore(8)
    import httpx
    async with httpx.AsyncClient() as client:
        res = await asyncio.gather(*(enrich_llm.call(client, key, b, sem, stats) for b in batches))
    del key
    got, tin, tc, tout, paid = {}, 0, 0, 0, 0
    for b, r in zip(batches, res):
        if not r: continue
        if not r.get("from_cache"):  # cache hits cost nothing now: not in the cost total
            paid += 1
            tin += r["usage"]["in"]; tc += r["usage"]["cached"]; tout += r["usage"]["out"]
        want = {c["pid"] for c in b}
        for x in r["cards"]:
            if x["pid"] in want:
                got[x["pid"]] = {"aliases": [a.strip()[:80] for a in x["aliases"] if a.strip()][:10],
                                 "not_for": [a.strip()[:100] for a in x["not_for"] if a.strip()][:3]}
    p = enrich_llm.PRICE
    usd = ((tin - tc) * p[0] + tc * p[1] + tout * p[2]) / 1e6
    return got, {"batches": len(batches), "paid_calls": paid, "cached_batches": stats["cached_batches"], "errors": stats["errors"],
                 "input_tokens": tin, "output_tokens": tout, "usd": round(usd, 5)}


def main():
    a = sys.argv[1:]
    opt = lambda k, d=None: a[a.index(k) + 1] if k in a else d
    cat = opt("--catalog", os.environ.get("STATCAN_CATALOG"))
    live = opt("--live", os.environ.get("STATCAN_LIVE"))
    seed = opt("--seed")  # first run only: a folder with aliases.jsonl (+ the vector file) made from the same catalog
    if not cat or not live: raise SystemExit("--catalog and --live are required (or STATCAN_CATALOG / STATCAN_LIVE)")
    live = os.path.abspath(live)
    sim = int(opt("--simulate-changed", 0))
    keep = int(opt("--keep", 2))
    dry = "--dry-run" in a
    cur = os.path.join(live, "current")
    prev = os.path.realpath(cur) if os.path.islink(cur) else None
    T, t0 = {}, time.time()

    # 1. cards (in memory)
    t = time.time()
    cards = build_cards.build(cat)
    T["cards_s"] = round(time.time() - t, 1)

    # 2. diff against the previous generation's alias store (pid -> aliases, not_for, sha)
    t = time.time()
    shas = {c["pid"]: stable_sha(c) for c in cards}
    if prev and os.path.exists(f"{prev}/aliases.jsonl"):
        store = {x["pid"]: x for x in map(json.loads, open(f"{prev}/aliases.jsonl"))}
    elif seed and os.path.exists(f"{seed}/aliases.jsonl"):  # first run: the seed aliases were made from the same catalog's cards
        store = {x["pid"]: {**x, "sha": shas.get(x["pid"], "")} for x in map(json.loads, open(f"{seed}/aliases.jsonl"))}
    else:  # cold start: every table is new and gets enriched
        store = {}
    if sim:  # test hook: pretend N tables changed their metadata
        rnd = random.Random(sim)
        for pid in rnd.sample(sorted(store), sim): store[pid]["sha"] = "simulated"
    todo = [c for c in cards if store.get(c["pid"], {}).get("sha") != shas[c["pid"]]]
    retired = sorted(p for p in store if p not in shas)
    new = sorted(c["pid"] for c in todo if c["pid"] not in store)
    changed = sorted(c["pid"] for c in todo if c["pid"] in store)
    T["diff_s"] = round(time.time() - t, 1)
    enrich_llm.BASE = live  # content-addressed batch cache: live/llm_cache (shared by all generations)
    diff = {"tables": len(cards), "new": new, "changed": changed if len(changed) <= 20 else len(changed), "retired": retired}

    if dry:
        bs = batches_of(todo)
        hits = sum(os.path.exists(enrich_llm.cache_path(b)) for b in bs)
        rep = {"dry_run": True, "catalog": cat, "live": live, "current": prev, **diff,
               "llm_plan": {"batches": len(bs), "cached_batches": hits, "paid_calls": len(bs) - hits},
               "seconds": {**T, "total": round(time.time() - t0, 1)}}
        print(json.dumps(rep))
        return

    gen = os.path.join(live, "gen_" + datetime.datetime.now().strftime("%Y%m%dT%H%M%S_%f"))
    os.makedirs(f"{live}/llm_cache", exist_ok=True)
    os.makedirs(gen)
    try:
        write_jsonl(f"{gen}/cards_base.jsonl", cards)

        # 3. enrich new/changed only
        t = time.time()
        cost = {"batches": 0, "paid_calls": 0, "usd": 0.0}
        if todo:
            got, cost = asyncio.run(enrich(todo))
            for pid, x in got.items(): store[pid] = {"pid": pid, **x, "sha": shas[pid]}
            failed = [c["pid"] for c in todo if c["pid"] not in got]
            if failed: cost["failed_pids"] = failed[:20]  # kept with their old (or no) aliases; retried next run
        for p in retired: store.pop(p, None)
        write_jsonl(f"{gen}/aliases.jsonl", [store[p] for p in sorted(store)])
        T["enrich_s"] = round(time.time() - t, 1)

        # 4. assemble card_text
        t = time.time()
        out = []
        for c in cards:
            s = store.get(c["pid"], {})
            c = {**c, "aliases": s.get("aliases", []), "not_for": s.get("not_for", [])}
            c["card_text"] = assemble.card_text(c)
            out.append(c)
        write_jsonl(f"{gen}/enriched_tables.jsonl", out)
        T["assemble_s"] = round(time.time() - t, 1)

        # 5. vectors (incremental against the previous generation)
        t = time.time()
        pv = f"{prev}/{VEC}" if prev and os.path.exists(f"{prev}/{VEC}") else (f"{seed}/{VEC}" if seed and os.path.exists(f"{seed}/{VEC}") else None)
        if not os.environ.get("STATCAN_EMBED_MODEL_DIR"): raise RuntimeError("STATCAN_EMBED_MODEL_DIR is required (bge-small ONNX folder)")
        r = subprocess.run(["node", f"{HERE}/update_vectors.ts", *(["--prev", pv] if pv else []), "--cards", f"{gen}/enriched_tables.jsonl", "--out", f"{gen}/{VEC}"],
                           check=True, capture_output=True, text=True, env=NODE_ENV, cwd=ENGINE)
        vstats = json.loads(r.stdout.strip().splitlines()[-1])
        T["vectors_s"] = round(time.time() - t, 1)

        # 6. coords from the same catalog
        t = time.time()
        py = [sys.executable, "-I", "-B"]
        subprocess.run(py + [f"{HERE}/coord_index.py", "--catalog", cat, "--cards", f"{gen}/cards_base.jsonl", "--out", f"{gen}/coord_index.tsv"],
                       check=True, stdout=subprocess.DEVNULL)
        T["coords_s"] = round(time.time() - t, 1)

        # 7. acronyms
        t = time.time()
        r = subprocess.run(py + [f"{HERE}/acronyms.py", "--cards", f"{gen}/cards_base.jsonl", "--coords", f"{gen}/coord_index.tsv",
                                 "--out", f"{gen}/acronyms.json"], check=True, capture_output=True, text=True)
        astats = json.loads(r.stdout.strip().splitlines()[-1])
        T["acronyms_s"] = round(time.time() - t, 1)

        # 8. check: every output covers exactly the catalog's tables
        pids = set(shas)
        enr = {json.loads(l)["pid"] for l in open(f"{gen}/enriched_tables.jsonl")}
        coord_p = set()
        with open(f"{gen}/coord_index.tsv") as f:
            for line in f: coord_p.add(line.split("\t", 1)[0])
        with_members = {c["pid"] for c in cards if any(d["role"] != "geography" for d in c["dimensions"])}
        check = {"enriched_eq_catalog": enr == pids, "vectors_eq_catalog": vstats["count"] == len(pids),
                 "coords_subset_catalog": coord_p <= pids, "coords_missing": len(with_members - coord_p),
                 "retired_absent": not (set(retired) & (enr | coord_p))}
        if not (check["enriched_eq_catalog"] and check["vectors_eq_catalog"] and check["coords_subset_catalog"] and check["retired_absent"]):
            raise RuntimeError(f"generation check failed: {check}")

        rep = {"date": datetime.date.today().isoformat(), "catalog": cat, "generation": os.path.basename(gen),
               "previous": os.path.basename(prev) if prev else None, **diff, "changed_or_new": len(todo), "simulated": sim,
               "llm": cost, "vectors": vstats, "acronyms": astats, "check": check}
        rep["seconds"] = {**T, "total": round(time.time() - t0, 1)}
        json.dump(rep, open(f"{gen}/update_report.json", "w"), indent=1)
    except BaseException:
        shutil.rmtree(gen, ignore_errors=True)  # a failed build never becomes current
        raise

    # 9. atomic cutover: symlink to the new generation under a temp name, then rename over live/current
    tmp = os.path.join(live, f".current.{os.getpid()}")
    if os.path.lexists(tmp): os.remove(tmp)
    os.symlink(os.path.basename(gen), tmp)
    os.replace(tmp, cur)
    # prune: keep the newest `keep` generations (current + previous for rollback)
    gens = sorted(d for d in os.listdir(live) if d.startswith("gen_"))
    for d in gens[:-keep]:
        if os.path.join(live, d) != os.path.realpath(cur): shutil.rmtree(os.path.join(live, d), ignore_errors=True)
    print(json.dumps(rep))


if __name__ == "__main__":
    main()

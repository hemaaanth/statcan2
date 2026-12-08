"""Step 1a (deterministic part): one enriched card per queryable table (8,261 = WDS + Census 2021).

Reads the read-only Unit 1 catalog (catalog.duckdb: tables + members). Writes build/cards_base.jsonl.
Each card: metadata, dimension names, top non-geo member labels, and an authority/scope tier.
No network. Re-runnable. Usage: build_cards.py --catalog catalog.duckdb --out cards_base.jsonl (update.py calls build()).
"""
import datetime, json, re, sys, time
from collections import defaultdict
import duckdb

import os
CAT = os.environ.get("STATCAN_CATALOG", "catalog.duckdb")
OUT = sys.argv[sys.argv.index("--out") + 1] if "--out" in sys.argv else "cards_base.jsonl"
CAT = sys.argv[sys.argv.index("--catalog") + 1] if "--catalog" in sys.argv else CAT
# U2C: the stale cut-off follows the clock, not a fixed year.
NOW_YEAR = datetime.date.today().year
TOP_PER_DIM = 14

# Scope tiers. Narrow tiers lose to headline tables unless the query names the scope (see engine unlock regexes).
def tier_of(t):
    title = (t["title"] or "").lower()
    surveys = (t["surveys"] or "").lower()
    subjects = (t["subjects"] or "").lower()
    pmax = str(t["period_max"] or "")[:10]
    if t["family"] == "census_2021" or surveys.startswith("census of population"):
        return "census_snapshot"
    if t["archived"] != "2" or (pmax and pmax < f"{NOW_YEAR - 4}-01-01"):
        return "historical_archived"
    if "court" in surveys or re.search(r"\bcourts?\b", title):
        return "criminal_court_cases"
    if re.search(r"employment insurance", title) or "employment insurance" in surveys:
        return "specialized_program_ei"
    if "job vacancy" in surveys or re.search(r"\bjob vacanc", title):
        return "job_vacancies"
    if re.search(r"satellite account|economic account|environmental perspective", title) and "national gross domestic product" not in title:
        return "sector_economic_account"
    if "business conditions" in surveys:
        return "specialized_survey"
    levels = t["place_levels"] or []
    if not levels or "country" in levels:
        return "headline_national"
    if "province" in levels:
        return "headline_provincial"
    return "headline_cma"


def build(cat):
    """All cards from a catalog, in memory (no file writes: update.py --dry-run uses this)."""
    c = duckdb.connect(cat, read_only=True)
    cols = [r[0] for r in c.execute("describe select * from tables").fetchall()]
    tables = [dict(zip(cols, r)) for r in c.execute("select * from tables order by pid").fetchall()]
    # Non-geo members: dimension names, roles and parent paths.
    rows = c.execute("""select pid, dim_id, dim_name, dim_role, member_id, label, parent_id, depth, roles, terminated
                        from members order by pid, dim_id, member_id""").fetchall()
    dims = defaultdict(dict)        # pid -> dim_id -> {name, role, members: [...]}
    for pid, did, dname, drole, mid, label, parent, depth, roles, term in rows:
        d = dims[pid].setdefault(did, {"name": dname, "role": drole, "members": []})
        d["members"].append((mid, label, parent, depth or 0, roles or [], bool(term)))
    cards = []
    for t in tables:
        pid = t["pid"]
        dl, top = [], []
        geo_n = 0
        for did, d in sorted(dims.get(pid, {}).items()):
            dl.append({"id": did, "name": d["name"], "role": d["role"], "n": len(d["members"])})
            if d["role"] == "geography":
                geo_n += len(d["members"]); continue
            # Shallow, live members first (totals and headline categories), then the rest in catalog order.
            ms = sorted(d["members"], key=lambda m: (m[5], m[3], m[0]))
            seen, picked = set(), []
            for m in ms:
                if m[1] in seen: continue
                seen.add(m[1]); picked.append(m[1])
                if len(picked) >= TOP_PER_DIM: break
            top.append({"dim": d["name"], "labels": picked})
        pmin, pmax = str(t["period_min"] or "")[:10], str(t["period_max"] or "")[:10]
        cards.append({
            "pid": pid, "title": t["title"], "survey": t["surveys"] or "", "subjects": t["subjects"] or "",
            "frequency": t["frequency"] or "", "period_min": pmin, "period_max": pmax,
            "archived": t["archived"] != "2", "family": t["family"], "kind": t["kind"],
            "unit_families": list(t["unit_families"] or []), "geo_levels": list(t["place_levels"] or []),
            "series_count": t["series_count"], "cansim_id": t["cansim_id"], "table_number": t["table_number"],
            "dimensions": dl, "top_members": top, "n_geo_members": geo_n,
            "tier": tier_of(t),
        })
    c.close()
    return cards


def main():
    t0 = time.time()
    cards = build(CAT)
    with open(OUT, "w") as f:
        for cd in cards: f.write(json.dumps(cd, ensure_ascii=False) + "\n")
    from collections import Counter
    print(f"{len(cards)} cards in {time.time()-t0:.1f}s -> {OUT}")
    print(Counter(cd["tier"] for cd in cards).most_common())


if __name__ == "__main__":
    main()

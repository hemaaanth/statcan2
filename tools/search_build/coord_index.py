"""U2C coord_index: every non-geography member coordinate of every table, from the catalog ($0, local, ~10 s).

Drops geography by role AND by name: any dimension whose role is geography or whose name contains "geograph"
(the U2B index leaked 87k "Geography" rows whose role was "category").
Columns (TSV, no header):
  pid, dim_id, member_id, label, parent_path, dim_name, terminated, depth, is_total, unit_families, geo_levels, period_max, archived
Table-level columns come from cards_base.jsonl, which assemble.py builds from the catalog, so the file follows the catalog:
new tables appear, retired tables carry archived=1, and period_max moves with each data release.
Usage: coord_index.py --catalog catalog.duckdb --cards cards_base.jsonl --out coord_index.tsv
"""
import json, os, sys, time
import duckdb

CAT = os.environ.get("STATCAN_CATALOG", "catalog.duckdb")
B = "."


def main():
    out_path = sys.argv[sys.argv.index("--out") + 1] if "--out" in sys.argv else f"{B}/coord_index.tsv"
    t0 = time.time()
    cards = {}
    cards_path = sys.argv[sys.argv.index("--cards") + 1] if "--cards" in sys.argv else f"{B}/cards_base.jsonl"
    for l in open(cards_path):
        c = json.loads(l)
        cards[c["pid"]] = c
    # U2D: the catalog comes from the caller (update.py passes its --catalog), so new tables always get coordinates.
    cat = sys.argv[sys.argv.index("--catalog") + 1] if "--catalog" in sys.argv else CAT
    src = duckdb.connect(cat, read_only=True)
    rows = src.execute("""select pid, dim_id, dim_name, member_id, label, parent_id, depth, coalesce(list_contains(roles, 'total'), false), terminated
                          from members
                          where dim_role <> 'geography' and dim_name not ilike '%geograph%'
                          order by pid, dim_id, member_id""").fetchall()
    dropped = src.execute("""select count(*) from members where dim_role <> 'geography' and dim_name ilike '%geograph%'""").fetchone()[0]
    lab = {(p, d, m): (l, pa) for p, d, _, m, l, pa, _, _, _ in rows}
    n = 0
    tmp = out_path + ".tmp"
    with open(tmp, "w") as f:
        for p, d, dn, m, l, pa, depth, tot, term in rows:
            c = cards.get(p)
            if not c:
                continue
            path, cur, k = [], pa, 0
            while cur is not None and k < 4:
                x = lab.get((p, d, cur))
                if not x:
                    break
                path.append(x[0]); cur = x[1]; k += 1
            clean = lambda s: (s or "").replace("\t", " ").replace("\n", " ")
            f.write("\t".join([p, str(d), str(m), clean(l), clean(" > ".join(reversed(path))), clean(dn), "1" if term else "0",
                               str(depth or 0), "1" if tot else "0", ",".join(c["unit_families"]), ",".join(c["geo_levels"]),
                               c["period_max"][:10], "1" if c["archived"] else "0"]) + "\n")
            n += 1
    os.replace(tmp, out_path)
    stats = {"rows": n, "tables": len({r[0] for r in rows if r[0] in cards}), "geography_rows_dropped": dropped,
             "mb": round(os.path.getsize(out_path) / 1e6, 1), "seconds": round(time.time() - t0, 1)}
    json.dump(stats, open(out_path.replace(".tsv", ".stats.json"), "w"), indent=1)
    print(json.dumps(stats))


if __name__ == "__main__":
    main()

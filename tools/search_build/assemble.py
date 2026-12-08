"""card_text: the text of one table card that is embedded (bge-small) and shown to the pick_and_bind model.
update.py calls card_text() for every table (cards_base + aliases -> enriched_tables.jsonl)."""
TIER_TEXT = {"historical_archived": "discontinued or stale table", "census_snapshot": "2021 Census snapshot",
             "specialized_survey": "special business conditions survey", "criminal_court_cases": "court case statistics",
             "specialized_program_ei": "Employment Insurance program data", "job_vacancies": "job vacancy survey",
             "sector_economic_account": "sector satellite account"}


def card_text(c):
    al = "; ".join(c.get("aliases", []))
    dims = " | ".join(f"{d['dim']}: {', '.join(d['labels'][:10])}" for d in c["top_members"][:6])
    tier = TIER_TEXT.get(c["tier"], "")
    nf = ("Not for: " + "; ".join(c["not_for"]) + ".") if c.get("not_for") else ""
    return (f"{c['title']}. {al}. {c['survey']}; {c['subjects']}. {c['frequency']} {c['period_min'][:4]}-{c['period_max'][:4]}"
            f"{'; ' + tier if tier else ''}. {dims}. {nf}").strip()


"""Auto-acronym index: acronym -> expansion, mined from catalog titles, survey names and member labels ($0, local, ~5 s).

No hand list. Three general sources:
  1. Explicit:  "Some long name (SLN)" in a title or survey name, accepted when the initials of the words just before
                the parenthesis spell the acronym (so "(Monthly)" or "(2002=100)" never count).
  2. Initials:  a survey name, or a title segment that names an index/survey/program/database/accounts, with 2-7
                content words gives its initials ("Farm Input Price Index" -> fipi). Only 3+ letter initials are kept.
  3. Members:   (U2E) a member label carried by many tables, with 3-4 content words of 3+ letters, gives its initials
                ("Non-permanent residents" -> npr, "Unit labour cost" -> ulc). Hyphenated words count as separate words.
                Kept only when the label is in >= MEMBER_MIN_TABLES tables, beats any other label with the same initials
                3 to 1, does not start with a filler word ("other", "total", "all", ...), and has no digits or punctuation.
                Title and survey acronyms always win over member acronyms.
Stopword filter (zero false triggers): an initials acronym is dropped when it is a real word in the catalog vocabulary
(titles, survey names, member labels) or a common English word or everyday abbreviation (STOP below: "hrs", "avg",
"yoy", ...), so ordinary query words are never rewritten. When two names share an acronym, the one seen in more tables
wins (explicit forms count 3x). New tables, surveys and members are picked up by the next update run.
Usage: acronyms.py --cards cards_base.jsonl --coords coord_index.tsv --out acronyms.json [--no-members]
"""
import collections, json, os, re, sys, time

SKIP = set("of and the for on in by to at with from a an de du des la le et".split())
# Generic English function words, everyday words and everyday abbreviations people type in a search box. This is a
# language filter, not a topic list: it never names a table, a survey or a statistic.
STOP = set("""
all also and any are ask big but buy can car cat day did dog does each eat end far few fix fly for fun get got had has
her him his hot how its job let lot low man may men new nor not now off old one our out own pay per put ran red run
saw say see set she sit six son sun ten the too top try two use via war was way who why win yes yet you
also away back been best city does done down each else even ever from give good have help here high home into just
kind know last left less like line list long look made make many more most much must name near need next none only
open over part past plan rate real rest same save show side some such sure take than that them then they this time
town true turn very want week well went were what when whom will with work year your
hr hrs min mins sec secs yr yrs mo mos wk wks avg pct num qty yoy mom qoq ytd usd cad usa uk eu est approx vs etc aka
faq tbd pls thx btw imo lol omg idk gov govt dept intl natl info stat stats data chart graph plot tbl max sum std dev
ppl pop km kg lb lbs ft sq mph kph cm mm ml oz gal doc pdf csv api url www com org net app
""".split())
FILLER = set("other all total not no none any unspecified among excluding including less".split())
MEMBER_MIN_TABLES = 5
HEAD = re.compile(r"\b(index|indexes|indices|survey|program|programme|database|accounts?|census|system|register|estimates)\b", re.I)


def content_words(s):
    return [w for w in re.findall(r"[A-Za-z][A-Za-z'\-]*", s) if w.lower() not in SKIP]


def initials(ws):
    return "".join(w[0] for w in ws).lower()


def main():
    a = sys.argv[1:]
    arg = lambda k, d=None: a[a.index(k) + 1] if k in a else d
    cards_p, coords_p, out_p = arg("--cards"), arg("--coords"), arg("--out")
    t0 = time.time()
    cards = [json.loads(l) for l in open(cards_p)]
    texts = []
    for c in cards:
        texts.append(c["title"])
        texts += [s.strip() for s in re.split(r";\s*", c.get("survey") or "") if s.strip()]
    vocab = collections.Counter()
    for t in texts: vocab.update(w.lower() for w in re.findall(r"[A-Za-z]+", t) if not w.isupper())
    if coords_p and os.path.exists(coords_p):
        with open(coords_p) as f:
            for line in f:
                p = line.split("\t", 4)
                if len(p) > 3: vocab.update(w.lower() for w in re.findall(r"[A-Za-z]+", p[3]) if not w.isupper())
    cand = collections.defaultdict(collections.Counter)
    # 1. explicit "(ABC)"
    for t in texts:
        for m in re.finditer(r"\(([A-Z][A-Za-z&]{1,7})\)", t):
            ac = m.group(1)
            core = ac[:-1] if ac.endswith("s") and len(ac) > 2 else ac
            if not core.isupper(): continue
            ws = content_words(t[:m.start()])
            n = len(core)
            if len(ws) >= n and initials(ws[-n:]) == core.lower():
                cand[core.lower()][" ".join(ws[-n:]).lower()] += 3
    # 2. initials of survey names and of index/survey/program title segments
    for t in texts:
        whole = re.sub(r"\([^)]*\)", " ", t)  # whole name too: "Survey of Employment, Payrolls and Hours"
        for seg in {whole, *re.split(r"[,:;()\[\]]| - | by ", t)}:
            seg = seg.strip()
            if not seg or not HEAD.search(seg): continue
            ws = content_words(seg)
            if not 2 <= len(ws) <= 7 or any(len(w) < 2 for w in ws): continue
            ac = initials(ws)
            if len(ac) < 3 or vocab.get(ac, 0) >= 2: continue
            cand[ac][" ".join(ws).lower()] += 1
    # 3. member labels carried by many tables (U2E)
    member = collections.defaultdict(collections.Counter)
    if "--no-members" not in a and coords_p and os.path.exists(coords_p):
        tabs = collections.defaultdict(set)
        with open(coords_p) as f:
            for line in f:
                p = line.split("\t", 4)
                lab = p[3].strip().lower() if len(p) > 3 else ""
                if lab and not re.search(r"[\d()/,;:%$&.+]", lab): tabs[lab].add(p[0])
        for lab, ps in tabs.items():
            if len(ps) < MEMBER_MIN_TABLES: continue
            ws = [w for w in re.findall(r"[a-z][a-z']*", lab.replace("-", " ")) if w not in SKIP]
            if not 3 <= len(ws) <= 4: continue
            if ws[0] in FILLER or any(len(w) < 3 for w in ws): continue
            member[initials(ws)][" ".join(ws)] += len(ps)
    out = {}
    for ac, c in member.items():
        if ac in cand or ac in STOP or vocab.get(ac, 0) >= 1: continue
        (exp, n), *rest = c.most_common(2)
        if rest and n < 3 * rest[0][1]: continue
        out[ac] = {"expansion": exp, "tables": n, "alts": [], "source": "member"}
    for ac, c in cand.items():
        exp, n = c.most_common(1)[0]
        if ac in SKIP or len(ac) < 2: continue
        if n < 3 and ac in STOP: continue  # initials only (no explicit "(ABC)" form): never a common word
        if len(ac) == 2 and n < 3: continue  # two-letter forms only from an explicit "(XY)"
        out[ac] = {"expansion": exp, "tables": n, "alts": [e for e, _ in c.most_common(3)[1:]], "source": "title"}
    tmp = out_p + ".tmp"
    json.dump(dict(sorted(out.items())), open(tmp, "w"), indent=0, ensure_ascii=False)
    os.replace(tmp, out_p)
    print(json.dumps({"acronyms": len(out), "member_acronyms": sum(v["source"] == "member" for v in out.values()), "titles": len(cards), "names": len(texts), "seconds": round(time.time() - t0, 1)}))


if __name__ == "__main__":
    main()

/**
 * Place names for query understanding. The gazetteer comes from the catalog itself: every member label shaped like
 * "Halifax, Nova Scotia" or "Ottawa - Gatineau, Ontario part, Ontario/Quebec" that appears in at least 3 tables, plus the
 * provinces, territories and common aliases. Nothing is hard-coded per city.
 */
import type { TableDoc } from "./backend.ts";
import { fold } from "./text.ts";

export const PROVINCES = ["Newfoundland and Labrador", "Prince Edward Island", "Nova Scotia", "New Brunswick", "Quebec", "Ontario", "Manitoba",
  "Saskatchewan", "Alberta", "British Columbia", "Yukon", "Northwest Territories", "Nunavut"];

export const PROVINCE_ALIAS: Record<string, string> = {
  bc: "British Columbia", "b.c.": "British Columbia", pei: "Prince Edward Island", "p.e.i.": "Prince Edward Island",
  nwt: "Northwest Territories", newfoundland: "Newfoundland and Labrador", nfld: "Newfoundland and Labrador", nl: "Newfoundland and Labrador",
  ns: "Nova Scotia", nb: "New Brunswick", qc: "Quebec", "quebec province": "Quebec", sask: "Saskatchewan", sk: "Saskatchewan",
  mb: "Manitoba", ab: "Alberta", yt: "Yukon", nu: "Nunavut", labrador: "Newfoundland and Labrador",
};

/** City aliases that do not follow from member labels. */
export const CITY_ALIAS: Record<string, string> = {
  gta: "Toronto", montreal: "Montréal", "quebec city": "Québec", ottawa: "Ottawa - Gatineau", gatineau: "Ottawa - Gatineau",
  "kitchener": "Kitchener - Cambridge - Waterloo", waterloo: "Kitchener - Cambridge - Waterloo", "st johns": "St. John's",
  "st. john's": "St. John's", "st john's": "St. John's", "greater sudbury": "Greater Sudbury", sudbury: "Greater Sudbury",
};

// Two-letter province codes are also English words ("on", "ns"...). Only accept them when written in upper case.
const UPPER_ONLY = new Set(["on", "ns", "nb", "nl", "qc", "sk", "mb", "ab", "yt", "nu", "bc"]);

const PROV_RX = PROVINCES.join("|");
const LABEL_RX = new RegExp(`^([^,\\[(]+), (?:${PROV_RX})(?: part)?(?:, (?:${PROV_RX})(?:/(?:${PROV_RX}))?)?(?: and (?:${PROV_RX}))?$`);

/** Common English words that are also small place names. */
export const COMMON_WORDS = new Set(["price", "hope", "mission", "major", "capital", "north", "south", "east", "west", "enterprise", "standard",
  "outlook", "legal", "imperial", "central", "success", "paradise", "gold", "chance", "harbour", "lake", "river", "beach", "island", "first",
  "money", "plenty", "wells", "ward", "rich", "young", "kent", "victoria harbour", "liberty", "union", "unity", "valley", "summit", "grand"]);
const GENERIC_MIN = 15;

export interface PlaceHit { label: string; span: string; province: boolean }

export class Gazetteer {
  readonly names: Map<string, string>;
  private readonly rx: RegExp;

  constructor(names: Map<string, string>) {
    this.names = names;
    for (const p of PROVINCES) names.set(fold(p), p);
    for (const [k, v] of Object.entries(PROVINCE_ALIAS)) names.set(k, v);
    for (const [k, v] of Object.entries(CITY_ALIAS)) names.set(k, v);
    const keys = [...names.keys()].sort((a, b) => b.length - a.length).map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    this.rx = new RegExp(`(?<![a-z0-9])(${keys.join("|")})(?![a-z0-9])`, "g");
  }

  static fromTables(docs: TableDoc[]): Gazetteer {
    const count = new Map<string, Set<string>>();
    for (const d of docs) {
      if (!d.place_levels.length && !/geograph/i.test(d.search_dimensions)) continue;
      for (const raw of d.search_members.split(" | ")) {
        const m = LABEL_RX.exec(raw.trim());
        if (!m) continue;
        const city = m[1].trim();
        let s = count.get(city);
        if (!s) count.set(city, (s = new Set()));
        s.add(d.pid);
      }
    }
    // Place names that are also common catalog words ("Price", "North", "Major", "Capital") are not places in a query.
    const generic = new Map<string, number>();
    const titles = docs.map((d) => ` ${fold(`${d.title} ${d.search_dimensions}`)} `);
    const best = new Map<string, [string, number]>();
    for (const [city, pids] of count) {
      if (pids.size < 3) continue;
      const key = fold(city).trim();
      for (const k of new Set([key, ...key.split(" - ").map((x) => x.trim())])) {
        if (k.length < 4 || COMMON_WORDS.has(k)) continue;
        if (pids.size < 40 && !generic.has(k)) {
          const rx = new RegExp(`(?<![a-z0-9])${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`);
          let n = 0;
          for (const t of titles) if (t.includes(k) && rx.test(t) && ++n >= GENERIC_MIN) break;
          generic.set(k, n);
        }
        if ((generic.get(k) ?? 0) >= GENERIC_MIN) continue;
        const prev = best.get(k);
        if (!prev || pids.size > prev[1]) best.set(k, [city, pids.size]);
      }
    }
    return new Gazetteer(new Map([...best].map(([k, v]) => [k, v[0]])));
  }

  /** Places named in the query, in order, without duplicates. */
  find(q: string): PlaceHit[] {
    const out: PlaceHit[] = [];
    const lq = fold(q);
    for (const m of lq.matchAll(this.rx)) {
      const span = m[1];
      if (UPPER_ONLY.has(span) && q.slice(m.index, m.index + span.length) !== span.toUpperCase()) continue;
      const label = this.names.get(span)!;
      if (!out.some((h) => h.label === label)) out.push({ label, span, province: PROVINCES.includes(label) });
    }
    return out;
  }
}

export const FOREIGN = /\b(germany|france|italy|spain|japan|china|india|mexico|brazil|russia|united kingdom|england|britain|australia|united states|usa|america|korea|nigeria|egypt|sweden|norway|netherlands|ireland|pakistan|philippines|vietnam|europe|european union)\b/i;
/** Case-sensitive short forms: "US unemployment", "U.S. GDP", "UK inflation". Lower-case "us" is a pronoun. */
export const FOREIGN_SHORT = /(?:^|[^A-Za-z])(US|U\.S\.A?\.?|UK|U\.K\.|EU)(?![A-Za-z])/;
/** Topics where a foreign place is still a Canadian statistic (trade partner, country of birth, travel). */
export const FOREIGN_OK = /immigra|import|export|trade|born|birth|citizen|travel|visitor|touris|student|refugee|investment|origin|exchange rate|border|cross|\btrips?\b|\bvisits?\b/i;

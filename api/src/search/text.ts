/**
 * Shared text helpers for retrieval: accent folding, tokenizing and the Porter stemmer (Porter 1980, as in Snowball "porter").
 * Retrieval tokens keep 2-letter words (us, ei, ai, bc, qc, on) and drop only stopwords, 1-letter tokens and bare years.
 */

export const fold = (s: string | null | undefined): string =>
  (s ?? "").normalize("NFKD").replace(/\p{Mn}/gu, "").toLowerCase();

// Words that carry no topic. "canada" is here because ~6,400 tables list it as a member; geography has its own prior.
// Two-letter topic words (us, ei, ai, bc, qc, on, pe, ns, nb, mb, sk, ab, yt, nt, nu, gd) are NOT stopwords.
export const STOP = new Set(`a an and are as at be by for from has have how i in is it its of or that the this to was were what when where
which who why will with about over into per can do does did much many me my our your their there than then them they you we vs versus
compared compare show give tell get chart graph data statistics stats number numbers canada canadian canadians latest recent please
would could should been being also any some`.split(/\s+/));

export function words(s: string | null | undefined): string[] {
  return fold(s).match(/[a-z0-9]+/g) ?? [];
}

const stemCache = new Map<string, string>();

export function tokens(s: string | null | undefined, keepStop = false): string[] {
  const out: string[] = [];
  for (const w of words(s)) {
    if (w.length < 2) continue;
    if (!keepStop && STOP.has(w)) continue;
    if (/^(19|20)\d\d$/.test(w)) continue;
    out.push(stem(w));
  }
  return out;
}

export function stem(w: string): string {
  let s = stemCache.get(w);
  if (s === undefined) {
    s = porter(w);
    if (stemCache.size > 200_000) stemCache.clear();
    stemCache.set(w, s);
  }
  return s;
}

// ---------------- Porter stemmer ----------------
const step2list: Record<string, string> = {
  ational: "ate", tional: "tion", enci: "ence", anci: "ance", izer: "ize", bli: "ble", alli: "al", entli: "ent", eli: "e", ousli: "ous",
  ization: "ize", ation: "ate", ator: "ate", alism: "al", iveness: "ive", fulness: "ful", ousness: "ous", aliti: "al", iviti: "ive",
  biliti: "ble", logi: "log",
};
const step3list: Record<string, string> = { icate: "ic", ative: "", alize: "al", iciti: "ic", ical: "ic", ful: "", ness: "" };
const c = "[^aeiou]";
const v = "[aeiouy]";
const C = c + "[^aeiouy]*";
const V = v + "[aeiou]*";
const mgr0 = new RegExp("^(" + C + ")?" + V + C);
const meq1 = new RegExp("^(" + C + ")?" + V + C + "(" + V + ")?$");
const mgr1 = new RegExp("^(" + C + ")?" + V + C + V + C);
const sV = new RegExp("^(" + C + ")?" + v);

export function porter(w: string): string {
  if (w.length < 3) return w;
  let stem: string;
  let suffix: string;
  let re: RegExp, re2: RegExp, re3: RegExp, re4: RegExp;
  const firstch = w[0];
  if (firstch === "y") w = "Y" + w.slice(1);

  // Step 1a
  re = /^(.+?)(ss|i)es$/; re2 = /^(.+?)([^s])s$/;
  if (re.test(w)) w = w.replace(re, "$1$2");
  else if (re2.test(w)) w = w.replace(re2, "$1$2");

  // Step 1b
  re = /^(.+?)eed$/; re2 = /^(.+?)(ed|ing)$/;
  if (re.test(w)) {
    const fp = re.exec(w)!;
    if (mgr0.test(fp[1])) w = w.slice(0, -1);
  } else if (re2.test(w)) {
    const fp = re2.exec(w)!;
    stem = fp[1];
    if (sV.test(stem)) {
      w = stem;
      re2 = /(at|bl|iz)$/; re3 = /([^aeiouylsz])\1$/; re4 = new RegExp("^" + C + v + "[^aeiouwxy]$");
      if (re2.test(w)) w = w + "e";
      else if (re3.test(w)) w = w.slice(0, -1);
      else if (re4.test(w)) w = w + "e";
    }
  }

  // Step 1c
  re = /^(.+?)y$/;
  if (re.test(w)) {
    const fp = re.exec(w)!;
    stem = fp[1];
    if (sV.test(stem)) w = stem + "i";
  }

  // Step 2
  re = /^(.+?)(ational|tional|enci|anci|izer|bli|alli|entli|eli|ousli|ization|ation|ator|alism|iveness|fulness|ousness|aliti|iviti|biliti|logi)$/;
  if (re.test(w)) {
    const fp = re.exec(w)!;
    stem = fp[1]; suffix = fp[2];
    if (mgr0.test(stem)) w = stem + step2list[suffix];
  }

  // Step 3
  re = /^(.+?)(icate|ative|alize|iciti|ical|ful|ness)$/;
  if (re.test(w)) {
    const fp = re.exec(w)!;
    stem = fp[1]; suffix = fp[2];
    if (mgr0.test(stem)) w = stem + step3list[suffix];
  }

  // Step 4
  re = /^(.+?)(al|ance|ence|er|ic|able|ible|ant|ement|ment|ent|ou|ism|ate|iti|ous|ive|ize)$/;
  re2 = /^(.+?)(s|t)(ion)$/;
  if (re.test(w)) {
    const fp = re.exec(w)!;
    stem = fp[1];
    if (mgr1.test(stem)) w = stem;
  } else if (re2.test(w)) {
    const fp = re2.exec(w)!;
    stem = fp[1] + fp[2];
    if (mgr1.test(stem)) w = stem;
  }

  // Step 5
  re = /^(.+?)e$/;
  if (re.test(w)) {
    const fp = re.exec(w)!;
    stem = fp[1];
    re2 = meq1;
    re3 = new RegExp("^" + C + v + "[^aeiouwxy]$");
    if (mgr1.test(stem) || (re2.test(stem) && !re3.test(stem))) w = stem;
  }
  re = /ll$/;
  if (re.test(w) && mgr1.test(w)) w = w.slice(0, -1);

  if (firstch === "y") w = "y" + w.slice(1);
  return w;
}

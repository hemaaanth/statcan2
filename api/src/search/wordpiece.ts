/**
 * BERT uncased WordPiece tokenizer (the HuggingFace `BertNormalizer` + `BertPreTokenizer` + `WordPiece` pipeline).
 * It reads the `tokenizer.json` that ships with the bge-small model, so the vocabulary is never copied into the repo.
 */
import { readFileSync } from "node:fs";

export interface Encoded { ids: number[]; length: number }

const isControl = (cp: number) => {
  if (cp === 9 || cp === 10 || cp === 13) return false;
  return (cp < 32) || (cp >= 0x7f && cp < 0xa0) || /\p{Cc}|\p{Cf}/u.test(String.fromCodePoint(cp));
};
const isWhitespace = (cp: number) => cp === 32 || cp === 9 || cp === 10 || cp === 13 || /\p{Zs}/u.test(String.fromCodePoint(cp));
const isChinese = (cp: number) =>
  (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x20000 && cp <= 0x2a6df) ||
  (cp >= 0x2a700 && cp <= 0x2b73f) || (cp >= 0x2b740 && cp <= 0x2b81f) || (cp >= 0x2b820 && cp <= 0x2ceaf) ||
  (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0x2f800 && cp <= 0x2fa1f);
const isPunct = (cp: number) =>
  (cp >= 33 && cp <= 47) || (cp >= 58 && cp <= 64) || (cp >= 91 && cp <= 96) || (cp >= 123 && cp <= 126) ||
  /\p{P}/u.test(String.fromCodePoint(cp));

export class WordPiece {
  readonly vocab: Map<string, number>;
  readonly cls: number;
  readonly sep: number;
  readonly unk: number;
  readonly maxChars: number;

  constructor(vocab: Map<string, number>, maxChars = 100) {
    this.vocab = vocab;
    this.cls = vocab.get("[CLS]")!;
    this.sep = vocab.get("[SEP]")!;
    this.unk = vocab.get("[UNK]")!;
    this.maxChars = maxChars;
    if (this.cls === undefined || this.sep === undefined || this.unk === undefined) throw new Error("tokenizer vocabulary is missing special tokens");
  }

  static fromTokenizerJson(path: string): WordPiece {
    const json = JSON.parse(readFileSync(path, "utf8")) as { model: { type: string; vocab: Record<string, number>; max_input_chars_per_word?: number } };
    if (json.model.type !== "WordPiece") throw new Error(`unsupported tokenizer model ${json.model.type}`);
    return new WordPiece(new Map(Object.entries(json.model.vocab)), json.model.max_input_chars_per_word ?? 100);
  }

  /** BertNormalizer: clean text, pad CJK, lowercase, strip accents. Then BertPreTokenizer: split on whitespace and punctuation. */
  words(text: string): string[] {
    let clean = "";
    for (const ch of text) {
      const cp = ch.codePointAt(0)!;
      if (cp === 0 || cp === 0xfffd || isControl(cp)) continue;
      if (isWhitespace(cp)) clean += " ";
      else if (isChinese(cp)) clean += ` ${ch} `;
      else clean += ch;
    }
    clean = clean.toLowerCase().normalize("NFD").replace(/\p{Mn}/gu, "");
    const out: string[] = [];
    for (const chunk of clean.split(" ")) {
      if (!chunk) continue;
      let cur = "";
      for (const ch of chunk) {
        if (isPunct(ch.codePointAt(0)!)) {
          if (cur) out.push(cur);
          out.push(ch);
          cur = "";
        } else cur += ch;
      }
      if (cur) out.push(cur);
    }
    return out;
  }

  /** Greedy longest-match-first WordPiece over one word. */
  pieces(word: string, out: number[]) {
    const chars = Array.from(word);
    if (chars.length > this.maxChars) { out.push(this.unk); return; }
    const ids: number[] = [];
    let start = 0;
    while (start < chars.length) {
      let end = chars.length;
      let found: number | undefined;
      while (start < end) {
        const sub = (start > 0 ? "##" : "") + chars.slice(start, end).join("");
        const id = this.vocab.get(sub);
        if (id !== undefined) { found = id; break; }
        end--;
      }
      if (found === undefined) { out.push(this.unk); return; }
      ids.push(found);
      start = end;
    }
    out.push(...ids);
  }

  /** [CLS] tokens [SEP], truncated to maxLength tokens in total. */
  encode(text: string, maxLength = 512): Encoded {
    const ids: number[] = [this.cls];
    for (const w of this.words(text)) {
      this.pieces(w, ids);
      if (ids.length >= maxLength - 1) break;
    }
    if (ids.length > maxLength - 1) ids.length = maxLength - 1;
    ids.push(this.sep);
    return { ids, length: ids.length };
  }
}

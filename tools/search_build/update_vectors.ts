/**
 * U2C incremental vectors: reuse every vector whose embed text is unchanged; embed only new or changed tables; drop
 * retired ones. The embed-text sha per table lives in a sidecar (<out>.shas.json).
 * Usage: STATCAN_EMBED_MODEL_DIR=... node tools/search_build/update_vectors.ts --prev <old.f16> [--prev-shas <old.shas.json>]
 *          --cards <enriched_tables.jsonl> --out <new.f16>
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { Embedder, EMBED_DIM, normalize } from "../../api/src/search/embed.ts";
import { encodeVectorIndex, VectorIndex } from "../../api/src/search/vectors.ts";

const arg = (k: string) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : undefined; };
const prevPath = arg("--prev");
const cardsPath = arg("--cards")!;
const out = arg("--out")!;
const prevShasPath = arg("--prev-shas") ?? (prevPath ? `${prevPath}.shas.json` : undefined);

interface Card { pid: string; title: string; survey: string; subjects: string; aliases: string[]; top_members: { dim: string; labels: string[] }[] }
/** Same text as build_enriched_vectors.ts (title, aliases, survey, subjects, top members; no years, no not_for). */
function embedText(c: Card): string {
  const dims = c.top_members.slice(0, 6).map((d) => `${d.dim}: ${d.labels.slice(0, 10).join(", ")}`).join(". ");
  return `${c.title}. ${c.aliases.join("; ")}. ${c.survey}; ${c.subjects}. ${dims}`.slice(0, 3000);
}
const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

const t0 = performance.now();
const cards: Card[] = readFileSync(cardsPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
cards.sort((a, b) => a.pid.localeCompare(b.pid));
const texts = cards.map(embedText);
const shas = Object.fromEntries(cards.map((c, i) => [c.pid, sha(texts[i])]));
const prev = prevPath ? VectorIndex.load(prevPath) : undefined;
// No sidecar yet (first incremental run): the previous file was built from these same cards, so its shas are today's.
const prevShas: Record<string, string> = prevShasPath && existsSync(prevShasPath) ? JSON.parse(readFileSync(prevShasPath, "utf8")) : (prev ? { ...shas } : {});
const vecs: Float32Array[] = new Array(cards.length);
const todo: number[] = [];
cards.forEach((c, k) => {
  const at = prev?.pos.get(c.pid);
  if (at !== undefined && prevShas[c.pid] === shas[c.pid]) vecs[k] = prev!.matrix.slice(at * EMBED_DIM, (at + 1) * EMBED_DIM);
  else todo.push(k);
});
const tLoad = performance.now() - t0;
const tE = performance.now();
if (todo.length) {
  const emb = await Embedder.load();
  if (!emb) throw new Error("model not found; set STATCAN_EMBED_MODEL_DIR");
  for (let s = 0; s < todo.length; s += 32) {
    const part = todo.slice(s, s + 32);
    const vs = await emb.embed(part.map((k) => texts[k]), 512);
    vs.forEach((v, j) => { vecs[part[j]] = normalize(v); });
  }
}
const embedS = (performance.now() - tE) / 1000;
const removed = prev ? prev.header.pids.filter((p) => !(p in shas)).length : 0;
const buf = encodeVectorIndex({
  model: "Qdrant/bge-small-en-v1.5-onnx-Q", revision: "aa8f8b060edb00e03bfdd08813a2949946c8ba55", dim: EMBED_DIM, count: cards.length,
  pids: cards.map((c) => c.pid), built_at: new Date().toISOString().slice(0, 10), source_build_id: "u2c-incremental",
  text: "title. llm aliases. survey; subjects. dim: top members (x6); CLS pooling, L2-normalized, float16",
}, vecs);
writeFileSync(`${out}.tmp`, buf);
renameSync(`${out}.tmp`, out);
writeFileSync(`${out}.shas.json`, JSON.stringify(shas));
console.log(JSON.stringify({ count: cards.length, reused: cards.length - todo.length, embedded: todo.length, removed,
  load_s: +(tLoad / 1000).toFixed(1), embed_s: +embedS.toFixed(1), total_s: +((performance.now() - t0) / 1000).toFixed(1) }));

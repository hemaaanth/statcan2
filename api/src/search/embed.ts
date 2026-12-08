/**
 * Local query embeddings with quantized bge-small-en-v1.5 (onnxruntime-node, CPU, no network).
 * The model directory holds `model_optimized.onnx` + `tokenizer.json` (Qdrant/bge-small-en-v1.5-onnx-Q).
 * Pooling is the [CLS] vector, L2-normalized, as BGE and fastembed do.
 * If onnxruntime-node or the model files are missing, `load()` returns undefined and search falls back.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { WordPiece } from "./wordpiece.ts";

export const BGE_QUERY_PREFIX = "Represent this sentence for searching relevant passages: ";
export const EMBED_DIM = 384;
export const DEFAULT_MODEL_DIR = "/app/models/bge-small-en-v1.5";

type Ort = typeof import("onnxruntime-node");
type Session = Awaited<ReturnType<Ort["InferenceSession"]["create"]>>;

export class Embedder {
  readonly dir: string;
  private readonly ort: Ort;
  private readonly session: Session;
  readonly tokenizer: WordPiece;
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(dir: string, ort: Ort, session: Session, tokenizer: WordPiece) {
    this.dir = dir; this.ort = ort; this.session = session; this.tokenizer = tokenizer;
  }

  static modelDir(): string {
    return process.env.STATCAN_EMBED_MODEL_DIR || DEFAULT_MODEL_DIR;
  }

  static available(dir = Embedder.modelDir()): boolean {
    return existsSync(join(dir, "model_optimized.onnx")) && existsSync(join(dir, "tokenizer.json"));
  }

  static async load(dir = Embedder.modelDir(), threads = Number(process.env.STATCAN_EMBED_THREADS) || 1): Promise<Embedder | undefined> {
    if (!Embedder.available(dir)) return undefined;
    let ort: Ort;
    try {
      ort = await import("onnxruntime-node");
    } catch {
      return undefined;
    }
    const session = await ort.InferenceSession.create(join(dir, "model_optimized.onnx"), {
      intraOpNumThreads: threads, interOpNumThreads: 1, graphOptimizationLevel: "all", executionMode: "sequential",
    });
    return new Embedder(dir, ort, session, WordPiece.fromTokenizerJson(join(dir, "tokenizer.json")));
  }

  /** Embed texts as one padded batch. Returns L2-normalized 384-d vectors. Calls are serialized on one session. */
  embed(texts: string[], maxLength = 512): Promise<Float32Array[]> {
    const run = this.queue.then(() => this.run(texts, maxLength));
    this.queue = run.catch(() => undefined);
    return run;
  }

  async query(q: string): Promise<Float32Array> {
    return (await this.embed([BGE_QUERY_PREFIX + q], 128))[0];
  }

  private async run(texts: string[], maxLength: number): Promise<Float32Array[]> {
    if (!texts.length) return [];
    const enc = texts.map((t) => this.tokenizer.encode(t, maxLength));
    const len = Math.max(...enc.map((e) => e.length));
    const n = enc.length;
    const ids = new BigInt64Array(n * len);
    const mask = new BigInt64Array(n * len);
    const types = new BigInt64Array(n * len);
    enc.forEach((e, i) => e.ids.forEach((id, j) => { ids[i * len + j] = BigInt(id); mask[i * len + j] = 1n; }));
    const { Tensor } = this.ort;
    const out = await this.session.run({
      input_ids: new Tensor("int64", ids, [n, len]),
      attention_mask: new Tensor("int64", mask, [n, len]),
      token_type_ids: new Tensor("int64", types, [n, len]),
    });
    const hidden = out.last_hidden_state;
    const data = hidden.data as Float32Array;
    const dim = hidden.dims[2] as number;
    const vecs: Float32Array[] = [];
    for (let i = 0; i < n; i++) {
      const v = data.slice(i * len * dim, i * len * dim + dim);
      vecs.push(normalize(v));
    }
    return vecs;
  }
}

export function normalize(v: Float32Array): Float32Array {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  const k = s > 0 ? 1 / Math.sqrt(s) : 0;
  for (let i = 0; i < v.length; i++) v[i] *= k;
  return v;
}

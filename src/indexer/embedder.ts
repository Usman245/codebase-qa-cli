import path from "path";
import { CONFIG } from "../config";
import { scanFiles } from "./scanFiles";
import { chunkFile, CodeChunk } from "./chunker";
import { VectraStore, chunkToStored } from "../store/vectorStore";
import { ui } from "../util/spinner";

// Minimal shape of a transformers.js feature-extraction pipeline output.
interface EmbeddingTensor {
  data: Float32Array;
  dims: number[];
}
type FeatureExtractor = (
  input: string | string[],
  opts: { pooling: "mean"; normalize: boolean }
) => Promise<EmbeddingTensor>;

// @huggingface/transformers (transformers.js v3) is ESM-only, so load it lazily
// via dynamic import (this project is CommonJS). It keeps `sharp` optional/lazy,
// so text embeddings work without it. Loading is cached: the ~80MB model
// downloads once, then the same extractor instance is reused for every call.
let extractorPromise: Promise<FeatureExtractor> | null = null;

export async function getExtractor(): Promise<FeatureExtractor> {
  if (!extractorPromise) {
    extractorPromise = (async () => {
      const { pipeline } = await import("@huggingface/transformers");
      ui.update(
        `Loading embedding model (first run downloads ~80MB, then cached)…`
      );
      // dtype "q8" loads the quantized weights — a big CPU speedup. device "cpu"
      // is explicit (onnxruntime-node has no GPU here anyway).
      const extractor = await pipeline(
        "feature-extraction",
        CONFIG.embeddingModel,
        { dtype: CONFIG.embedDtype, device: "cpu" } as never
      );
      // Try to cap the tokenizer's max length at the model's trained length
      // (256). On some transformers.js versions `model_max_length` is a
      // getter-only property, so guard the assignment — the real length cap is
      // enforced by pre-truncating text in embedBatch() below.
      try {
        const tok = (extractor as unknown as { tokenizer?: { model_max_length?: number } })
          .tokenizer;
        if (tok) tok.model_max_length = CONFIG.embedMaxTokens;
      } catch {
        /* read-only in this version — the char-budget cap handles it */
      }
      return extractor as unknown as FeatureExtractor;
    })();
  }
  return extractorPromise;
}

// Upper bound on input characters, derived from the token cap (~4 chars/token
// is the usual rough estimate). Pre-truncating here bounds the model's work on
// huge chunks; the tokenizer still applies exact token-level truncation after.
const MAX_INPUT_CHARS = CONFIG.embedMaxTokens * 4;

/** Embed a batch of texts in one forward pass; returns one vector per input. */
async function embedBatch(texts: string[]): Promise<number[][]> {
  const extractor = await getExtractor();
  const clipped = texts.map((t) =>
    t.length > MAX_INPUT_CHARS ? t.slice(0, MAX_INPUT_CHARS) : t
  );
  const output = await extractor(clipped, { pooling: "mean", normalize: true });
  const dim = output.dims[output.dims.length - 1];
  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i++) {
    vectors.push(Array.from(output.data.slice(i * dim, (i + 1) * dim)));
  }
  return vectors;
}

/**
 * Embed many documents (chunks), batched for throughput. Texts are processed in
 * length-sorted order so each batch is made of similar-length chunks: the model
 * pads every item in a batch up to the longest one, so mixing a 10-token chunk
 * with a 256-token chunk wastes compute on padding. Sorting minimizes that. The
 * output is restored to the caller's original order.
 */
export async function embedDocuments(texts: string[]): Promise<number[][]> {
  const total = texts.length;
  const out: number[][] = new Array(total);
  // Indices sorted shortest-first (cheap proxy for token length: char count).
  const order = texts.map((_, i) => i).sort((a, b) => texts[a].length - texts[b].length);

  const start = Date.now();
  let done = 0;
  for (let i = 0; i < order.length; i += CONFIG.embedBatchSize) {
    const idxs = order.slice(i, i + CONFIG.embedBatchSize);
    const vectors = await embedBatch(idxs.map((j) => texts[j]));
    idxs.forEach((j, k) => (out[j] = vectors[k]));

    done += idxs.length;
    const secs = (Date.now() - start) / 1000;
    const rate = done / secs;
    const etaSecs = rate > 0 ? Math.round((total - done) / rate) : 0;
    ui.update(
      `Embedding chunks ${done}/${total} — ${rate.toFixed(0)}/s, ~${etaSecs}s left…`
    );
  }
  return out;
}

/** Embed a single search query. Same model/pooling as documents. */
export async function embedQuery(text: string): Promise<number[]> {
  const [vector] = await embedBatch([text]);
  return vector;
}

/**
 * The text we actually embed for a chunk. Prefixing the path + symbol name
 * gives the embedding lexical anchors, which measurably helps retrieval.
 */
export function embeddingText(chunk: CodeChunk): string {
  return `File: ${chunk.relPath}\nSymbol: ${chunk.name} (${chunk.kind})\n\n${chunk.code}`;
}

/** Wall-clock breakdown of a build, in milliseconds. */
export interface BuildTimings {
  scan: number;
  chunk: number;
  modelLoad: number;
  embed: number;
  store: number;
  total: number;
}

export interface BuildResult {
  files: number;
  chunks: number;
  parseFailures: number;
  timings: BuildTimings;
}

/** Full pipeline: scan -> chunk -> embed -> store. Rebuilds the index fresh. */
export async function buildIndex(
  repoPath: string,
  opts: { indexDir?: string } = {}
): Promise<BuildResult> {
  const t0 = performance.now();

  ui.update("Scanning source files…");
  const files = scanFiles(repoPath);
  const tScan = performance.now();

  ui.update(`Parsing ${files.length} files into chunks…`);
  const chunks: CodeChunk[] = [];
  let parseFailures = 0;
  for (const f of files) {
    try {
      chunks.push(...chunkFile(f.absPath, f.relPath));
    } catch (err) {
      parseFailures++;
      const msg = err instanceof Error ? err.message.slice(0, 80) : String(err);
      // A parse failure is worth surfacing permanently, not just on the
      // transient status line — pause the spinner to leave a real log line.
      ui.stop(`  ⚠ parse failed: ${f.relPath} — ${msg}`);
    }
  }
  const tChunk = performance.now();

  // Load (or reuse) the model as a separate, measured phase so its cost isn't
  // conflated with the actual embedding throughput (getExtractor sets its own
  // status message).
  await getExtractor();
  const tModel = performance.now();

  const vectors = await embedDocuments(chunks.map(embeddingText));
  const tEmbed = performance.now();

  ui.update(`Saving ${chunks.length} chunks to the index…`);
  const store = new VectraStore(opts.indexDir ?? CONFIG.indexDir);
  await store.reset();
  await store.insertMany(
    chunks.map((c, i) => ({ vector: vectors[i], chunk: chunkToStored(c) }))
  );
  const tStore = performance.now();

  const size = await store.size();
  return {
    files: files.length,
    chunks: size,
    parseFailures,
    timings: {
      scan: tScan - t0,
      chunk: tChunk - tScan,
      modelLoad: tModel - tChunk,
      embed: tEmbed - tModel,
      store: tStore - tEmbed,
      total: tStore - t0,
    },
  };
}

// --- Manual test runner: `npx tsx src/indexer/embedder.ts <repoPath>` ---------
if (require.main === module) {
  const target = process.argv[2] ?? process.cwd();
  buildIndex(path.resolve(target))
    .then((r) => {
      const s = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
      const rate = r.timings.embed > 0 ? r.chunks / (r.timings.embed / 1000) : 0;
      console.error(
        `\nDone. files=${r.files} chunks=${r.chunks} parseFailures=${r.parseFailures}`
      );
      console.error(
        `Timing — scan ${s(r.timings.scan)}, parse ${s(r.timings.chunk)}, ` +
          `model ${s(r.timings.modelLoad)}, embed ${s(r.timings.embed)} ` +
          `(${rate.toFixed(0)} chunks/s), store ${s(r.timings.store)}, ` +
          `total ${s(r.timings.total)}`
      );
    })
    .catch((err) => {
      console.error("Index build failed:", err.message);
      process.exit(1);
    });
}

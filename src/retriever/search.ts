import { CONFIG } from "../config";
import { embedQuery } from "../indexer/embedder";
import { VectraStore, SearchHit } from "../store/vectorStore";

export interface SearchOptions {
  topK?: number;
  indexDir?: string;
}

export async function search(
  question: string,
  opts: SearchOptions = {},
): Promise<SearchHit[]> {
  const topK = opts.topK ?? 5;
  const store = new VectraStore(opts.indexDir ?? CONFIG.indexDir);

  const queryVector = await embedQuery(question);
  return store.query(queryVector, topK);
}

// --- Manual test runner: `npx tsx src/retriever/search.ts "<question>" [k] ----
if (require.main === module) {
  const question = process.argv[2];
  const topK = process.argv[3] ? Number(process.argv[3]) : 5;
  if (!question) {
    console.error('usage: tsx src/retriever/search.ts "<question>" [topK]');
    process.exit(1);
  }

  search(question, { topK })
    .then((hits) => {
      console.error(`\nTop ${hits.length} chunks for: "${question}"\n`);
      hits.forEach((h, i) => {
        console.error(
          `#${i + 1}  score=${h.score.toFixed(4)}  ${h.chunk.relPath} ` +
            `» ${h.chunk.name} (${h.chunk.kind}, L${h.chunk.startLine}-${h.chunk.endLine})`,
        );
      });
      // Print the actual code of the top hit so relevance is easy to eyeball.
      if (hits[0]) {
        console.error("\n--- top hit source -------------------------------");
        console.error(hits[0].chunk.code);
        console.error("--------------------------------------------------");
      }
    })
    .catch((err) => {
      console.error("Search failed:", err.message);
      process.exit(1);
    });
}

import { LocalIndex } from "vectra";
import type { CodeChunk } from "../indexer/chunker";

/** What we persist per chunk and return from searches. */
export interface StoredChunk {
  id: string;
  relPath: string;
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
  code: string;
}

export interface SearchHit {
  chunk: StoredChunk;
  score: number;
}

/** Swappable vector-store contract (vectra today, Pinecone/etc. later). */
export interface VectorStore {
  /** Drop any existing index and start a fresh, empty one. */
  reset(): Promise<void>;
  /** Bulk-insert embedded chunks in a single index write. */
  insertMany(items: Array<{ vector: number[]; chunk: StoredChunk }>): Promise<void>;
  /** Vector similarity search; returns the top-k chunks with scores. */
  query(vector: number[], topK: number): Promise<SearchHit[]>;
  /** Number of stored items (0 if the index doesn't exist yet). */
  size(): Promise<number>;
}

export function chunkToStored(c: CodeChunk): StoredChunk {
  return {
    id: c.id,
    relPath: c.relPath,
    name: c.name,
    kind: c.kind,
    startLine: c.startLine,
    endLine: c.endLine,
    code: c.code,
  };
}

type Meta = Record<string, string | number | boolean>;

function toMeta(c: StoredChunk): Meta {
  return { ...c };
}

function fromMeta(m: Meta): StoredChunk {
  return {
    id: String(m.id),
    relPath: String(m.relPath),
    name: String(m.name),
    kind: String(m.kind),
    startLine: Number(m.startLine),
    endLine: Number(m.endLine),
    code: String(m.code),
  };
}

/** vectra-backed local vector store (a JSON index folder on disk). */
export class VectraStore implements VectorStore {
  private readonly index: LocalIndex;

  constructor(private readonly dir: string) {
    this.index = new LocalIndex(dir);
  }

  async reset(): Promise<void> {
    if (await this.index.isIndexCreated()) {
      await this.index.deleteIndex();
    }
    await this.index.createIndex({ version: 1, deleteIfExists: true });
  }

  async insertMany(
    items: Array<{ vector: number[]; chunk: StoredChunk }>
  ): Promise<void> {
    if (!(await this.index.isIndexCreated())) {
      await this.index.createIndex({ version: 1 });
    }
    // Single begin/end pair => the index file is rewritten once, not per item.
    await this.index.beginUpdate();
    try {
      for (const { vector, chunk } of items) {
        await this.index.insertItem({
          id: chunk.id,
          vector,
          metadata: toMeta(chunk),
        });
      }
      await this.index.endUpdate();
    } catch (err) {
      this.index.cancelUpdate();
      throw err;
    }
  }

  async query(vector: number[], topK: number): Promise<SearchHit[]> {
    if (!(await this.index.isIndexCreated())) {
      throw new Error(
        `No index at "${this.dir}". Build it first (run the indexer).`
      );
    }
    // Empty query string + no BM25 => pure vector similarity.
    const results = await this.index.queryItems(vector, "", topK);
    return results.map((r) => ({
      chunk: fromMeta(r.item.metadata as Meta),
      score: r.score,
    }));
  }

  async size(): Promise<number> {
    if (!(await this.index.isIndexCreated())) return 0;
    const stats = await this.index.getIndexStats();
    return stats.items;
  }
}

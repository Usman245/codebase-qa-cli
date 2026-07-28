import path from "path";
import os from "os";
import dotenv from "dotenv";

dotenv.config({
  path: path.join(os.homedir(), ".codebase-qa", ".env"),
  quiet: true,
});

function numEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

/** Central config, sourced from env with sensible defaults. */
export const CONFIG = {
  embeddingModel: process.env.EMBED_MODEL ?? "Xenova/all-MiniLM-L6-v2",
  embedBatchSize: numEnv("EMBED_BATCH_SIZE", 32),
  embedDtype: process.env.EMBED_DTYPE ?? "q8",
  embedMaxTokens: numEnv("EMBED_MAX_TOKENS", 256),

  // --- Answer step (Anthropic) ---------------------------------------------
  anthropicApiKey: process.env.ANTHROPIC_API_KEY ?? "",
  // Default to a fast/cheap Claude Haiku model. Override with ANSWER_MODEL.
  answerModel: process.env.ANSWER_MODEL ?? "claude-haiku-4-5",
  // Streamed, so a large ceiling is safe.
  answerMaxTokens: numEnv("ANSWER_MAX_TOKENS", 16000),
  // Top-k chunks fed to the model as grounding context.
  answerTopK: numEnv("ANSWER_TOP_K", 6),

  // --- Vector store --------------------------------------------------------
  indexDir:
    process.env.CODEBASEQA_INDEX ?? path.resolve(".codebaseqa", "index"),
} as const;

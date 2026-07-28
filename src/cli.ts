import readline from "readline";
import { Command } from "commander";
import { buildIndex } from "./indexer/embedder";
import { answerQuestion } from "./agent/answer";
import { VectraStore, SearchHit } from "./store/vectorStore";
import { ui } from "./util/spinner";
import type { Turn } from "./agent/session";
import {
  resolveRepoRoot,
  indexDirFor,
  computeSignature,
  readSignature,
  writeManifest,
  writeGitignore,
} from "./indexer/indexStatus";
import { ignoreIndexInRepo } from "./indexer/gitignoreAgent";
import {
  loadSession,
  saveTurn,
  clearSession,
  cleanupSessions,
} from "./agent/session";

interface RepoContext {
  repoRoot: string;
  indexDir: string;
}

function repoContext(): RepoContext {
  const repoRoot = resolveRepoRoot();
  return { repoRoot, indexDir: indexDirFor(repoRoot) };
}

/**
 * Make sure the current repo has a fresh index. Builds it if missing, or rebuilds
 * if the source files changed since last time (or `force` is set).
 */
async function ensureIndex(
  ctx: RepoContext,
  opts: { force?: boolean } = {}
): Promise<void> {
  const store = new VectraStore(ctx.indexDir);
  const size = await store.size();
  const signature = computeSignature(ctx.repoRoot);
  const upToDate = size > 0 && readSignature(ctx.indexDir) === signature;

  if (!opts.force && upToDate) return;

  if (opts.force) ui.start("Reindexing (forced)…");
  else if (size === 0) ui.start("No index yet for this repo — building it…");
  else ui.start("Code changed since last index — reindexing…");

  const result = await buildIndex(ctx.repoRoot, { indexDir: ctx.indexDir });
  writeManifest(ctx.indexDir, signature);
  writeGitignore(ctx.repoRoot);
  // Keep the local index out of the user's commits by ignoring it in the repo's
  // own root .gitignore (runs after embedding, idempotent).
  const gi = ignoreIndexInRepo(ctx.repoRoot);

  const { timings } = result;
  const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
  const rate = timings.embed > 0 ? result.chunks / (timings.embed / 1000) : 0;
  ui.stop(
    `✓ Indexed ${result.chunks} chunks from ${result.files} files in ${secs(timings.total)}` +
      (result.parseFailures ? ` (${result.parseFailures} parse failures)` : "")
  );
  // A concise, honest breakdown so it's obvious where the time went.
  console.error(
    `  scan ${secs(timings.scan)} · parse ${secs(timings.chunk)} · ` +
      `model ${secs(timings.modelLoad)} · embed ${secs(timings.embed)} ` +
      `(${rate.toFixed(0)} chunks/s) · store ${secs(timings.store)}`
  );
  if (gi.changed) {
    console.error(
      `  ${gi.created ? "created" : "updated"} .gitignore → ignoring .codebaseqa/`
    );
  }
}

function printSources(hits: SearchHit[]): void {
  process.stderr.write("--- sources used ---\n");
  hits.forEach((h, i) =>
    process.stderr.write(
      `[${i + 1}] ${h.chunk.relPath} » ${h.chunk.name} ` +
        `(${h.chunk.kind}, L${h.chunk.startLine}-${h.chunk.endLine}, score ${h.score.toFixed(3)})\n`
    )
  );
}

/** One-shot: answer a single question and exit. */
async function runAsk(
  question: string,
  opts: { topK?: string; reindex?: boolean; forget?: boolean }
): Promise<void> {
  const ctx = repoContext();
  // Tidy up sessions from terminals that have since closed.
  cleanupSessions();
  await ensureIndex(ctx, { force: opts.reindex });

  // Conversation memory scoped to this terminal (unless --forget).
  if (opts.forget) clearSession(ctx.repoRoot);
  const history = opts.forget ? [] : loadSession(ctx.repoRoot);

  console.error(`\nQ: ${question}\n`);
  if (history.length) {
    console.error(
      `(continuing this terminal's session — ${history.length} earlier ` +
        `question${history.length > 1 ? "s" : ""})\n`
    );
  }

  const { answer, hits } = await answerQuestion(question, {
    indexDir: ctx.indexDir,
    topK: opts.topK ? Number(opts.topK) : undefined,
    history,
    onText: (d) => process.stdout.write(d),
  });

  // Remember this exchange for follow-ups in the same terminal.
  saveTurn(ctx.repoRoot, { q: question, a: answer });

  process.stderr.write("\n\n");
  printSources(hits);
}

/**
 * Interactive chat, like Claude Code: index once, keep the model warm, and loop
 * on questions in a single terminal session. Conversation context lives in
 * memory for the whole session (and is mirrored to the terminal session file so
 * a later one-shot in the same terminal continues the thread).
 */
async function runChat(opts: {
  topK?: string;
  reindex?: boolean;
  forget?: boolean;
}): Promise<void> {
  const ctx = repoContext();
  cleanupSessions();
  await ensureIndex(ctx, { force: opts.reindex });

  if (opts.forget) clearSession(ctx.repoRoot);
  // Seed from any existing session so reopening the chat continues the thread.
  const history: Turn[] = opts.forget ? [] : loadSession(ctx.repoRoot);

  console.error(`\ncodebase-qa — chat about ${ctx.repoRoot}`);
  console.error(
    `Ask anything about the code. Commands: "exit" / Ctrl-C to quit, ` +
      `"forget" to clear context.` +
      (history.length ? ` (resuming ${history.length} earlier turns)` : "") +
      "\n"
  );

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: "› ",
  });

  const EXIT = new Set(["exit", "quit", ":q", ":quit"]);
  const FORGET = new Set(["forget", "/forget", "/new", "/clear"]);

  rl.on("SIGINT", () => rl.close()); // Ctrl-C quits gracefully
  rl.on("close", () => {
    console.error("\nBye.");
    process.exit(0);
  });

  rl.on("line", async (line) => {
    const q = line.trim();
    if (!q) return rl.prompt();
    if (EXIT.has(q)) return rl.close();
    if (FORGET.has(q)) {
      history.length = 0;
      clearSession(ctx.repoRoot);
      console.error("(context cleared)\n");
      return rl.prompt();
    }

    // Pause input while we stream an answer so lines don't interleave.
    rl.pause();
    try {
      const { answer, hits } = await answerQuestion(q, {
        indexDir: ctx.indexDir,
        topK: opts.topK ? Number(opts.topK) : undefined,
        history,
        onText: (d) => process.stdout.write(d),
      });
      history.push({ q, a: answer });
      saveTurn(ctx.repoRoot, { q, a: answer });
      process.stdout.write("\n\n");
      printSources(hits);
    } catch (err) {
      console.error(
        "\nError:",
        err instanceof Error ? err.message : String(err)
      );
    }
    process.stdout.write("\n");
    rl.resume();
    rl.prompt();
  });

  rl.prompt();
}

const program = new Command();

program
  .name("codebase-qa")
  .description(
    "Ask questions about the code repository in the current directory. " +
      "Indexes automatically on first use and re-indexes when code changes."
  )
  .version("1.0.0");

program
  .command("ask", { isDefault: true })
  .description(
    "Ask a question about the current repo. Run with no question to open an " +
      "interactive chat (like Claude Code)."
  )
  .argument("[question...]", "your question (omit to open interactive chat)")
  .option("-k, --top-k <n>", "number of code chunks to retrieve")
  .option("--reindex", "force a rebuild of the index before answering")
  .option("--forget", "start a fresh conversation (drop this terminal's context)")
  .action(async (questionParts: string[], opts) => {
    if (!questionParts || questionParts.length === 0) {
      await runChat(opts); // bare `codebase-qa` → interactive chat
    } else {
      await runAsk(questionParts.join(" "), opts);
    }
  });

program
  .command("chat")
  .description("Open an interactive chat session for the current repo")
  .option("-k, --top-k <n>", "number of code chunks to retrieve")
  .option("--reindex", "force a rebuild of the index before starting")
  .option("--forget", "start with a fresh conversation")
  .action(async (opts) => {
    await runChat(opts);
  });

program
  .command("index")
  .description("Build or rebuild the index for the current repo (no question)")
  .option("--force", "rebuild even if the index looks up to date")
  .action(async (opts: { force?: boolean }) => {
    const ctx = repoContext();
    await ensureIndex(ctx, { force: opts.force });
    const size = await new VectraStore(ctx.indexDir).size();
    console.error(`Index ready: ${size} chunks for ${ctx.repoRoot}`);
  });

program
  .command("forget")
  .description("Clear this terminal's conversation context for the current repo")
  .action(() => {
    const ctx = repoContext();
    cleanupSessions();
    clearSession(ctx.repoRoot);
    console.error("Forgot this terminal's conversation context.");
  });

program.parseAsync().catch((err) => {
  console.error("\nError:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});

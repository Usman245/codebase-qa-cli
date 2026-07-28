# codebase-qa

Ask questions about any code repository straight from your terminal. Point it at
a project, ask "how does authentication work here?", and get a concise,
**grounded** answer with citations to the exact files and functions it used.

```bash
$ codebase-qa "where is the anthropic model defined"

✓ Indexed 54 chunks from 13 files

Q: where is the anthropic model defined

The Anthropic model is defined in `src/config.ts` » CONFIG.answerModel:
    answerModel: process.env.ANSWER_MODEL ?? "claude-haiku-4-5",
It defaults to "claude-haiku-4-5" and can be overridden via ANSWER_MODEL.

--- sources used ---
[1] src/config.ts » <module> (module, L1-45, score 0.480)
[2] src/agent/answer.ts » answerQuestion (function, L34-84, score 0.097)
```

It is a **RAG** (Retrieval-Augmented Generation) tool: instead of dumping the
whole repo into a language model, it indexes the code locally, retrieves only
the handful of chunks relevant to your question, and asks Claude to answer using
just those. That keeps answers accurate, cheap, and fast.

---

## Table of contents

- [What it does](#what-it-does)
- [Install & quick start](#install--quick-start)
- [Configuration](#configuration)
- [How it works — the pipeline](#how-it-works--the-pipeline)
- [Project structure](#project-structure)
- [Module-by-module deep dive](#module-by-module-deep-dive)
- [Why these libraries](#why-these-libraries)
- [Design decisions & trade-offs](#design-decisions--trade-offs)
- [Commands & scripts](#commands--scripts)
- [The `.codebaseqa/` directory](#the-codebaseqa-directory)
- [Limitations & future work](#limitations--future-work)

---

## What it does

1. **Scans** the repository in your current directory for source files (respecting
   `.gitignore`).
2. **Chunks** each file into meaningful units — one chunk per function/class —
   using a real parser (Babel), not a naive "split every N lines".
3. **Embeds** every chunk into a vector **locally** (no API, no key, no rate
   limits) with a small Hugging Face model.
4. **Stores** those vectors in a local on-disk index (`vectra`).
5. **Retrieves** the top-k chunks most similar to your question.
6. **Answers** by feeding only those chunks to Claude with a strict "answer only
   from this context" prompt, then streams the reply to your terminal.

It runs as a **global CLI**: install once, then use it inside any repo. It
auto-indexes on first use and **re-indexes automatically when the code changes**,
so you never think about the index.

---

## Install & quick start

```bash
# from the project directory
npm install
npm run build          # compiles TypeScript -> dist/
npm link               # installs the `codebase-qa` command globally

# set your OpenRouter key once (see Configuration below)
mkdir "$HOME/.codebase-qa"
echo "OPENROUTER_API_KEY=sk-or-v1-..." > "$HOME/.codebase-qa/.env"

# now use it in ANY repo
cd /path/to/some/project
codebase-qa "how does the router decide which handler to call?"
```

The very first question in a repo downloads the embedding model (~80 MB, cached
forever after) and builds the index. Every later question reuses both — unless
the code changed, in which case it quietly re-indexes first.

> **Note:** only the *answer* step needs a network/API key. Scanning, chunking,
> embedding, and retrieval are 100% local.

---

## Configuration

`codebase-qa` is a **global** tool, so configuration is **per-user, not
per-repo**. It reads config from, in order of precedence:

1. Real environment variables (e.g. `export ANTHROPIC_API_KEY=...`)
2. A global config file at `~/.codebase-qa/.env`

It **deliberately never reads the scanned repo's own `.env`** — that would pull
in an unrelated project's secrets and miss your key. (See `src/config.ts` for the
reasoning in comments.)

| Variable             | Default                       | Purpose                                              |
| -------------------- | ----------------------------- | ---------------------------------------------------- |
| `OPENROUTER_API_KEY` | *(required for asking)*       | Your OpenRouter API key ([get one](https://openrouter.ai/keys)). |
| `ANSWER_MODEL`       | `openai/gpt-4o-mini`          | Any OpenRouter model id — e.g. `openai/gpt-4o`, `anthropic/claude-3.5-haiku`. Default is a cheap, capable model. |
| `OPENROUTER_BASE_URL`| `https://openrouter.ai/api/v1`| OpenRouter API base URL.                             |
| `ANSWER_MAX_TOKENS`  | `16000`                       | Max tokens in the answer.                            |
| `ANSWER_TOP_K`       | `6`                           | How many code chunks to retrieve as context.         |
| `EMBED_MODEL`        | `Xenova/all-MiniLM-L6-v2`     | Local embedding model.                               |
| `EMBED_BATCH_SIZE`   | `32`                          | Chunks embedded per forward pass (throughput knob).  |
| `CODEBASEQA_INDEX`   | `.codebaseqa/index`           | Override where the index is written.                 |

See `.env.example` for a copy-paste starting point.

---

## How it works — the pipeline

```
                         codebase-qa "your question"
                                      │
              ┌───────────────────────┴────────────────────────┐
              │  1. Is the index fresh? (indexStatus.ts)        │
              │     signature = hash(paths + sizes + mtimes)    │
              └───────────────────────┬────────────────────────┘
                    stale / missing   │   up-to-date
                          ▼           │        │
   ┌──────────────────────────────┐   │        │
   │ INDEXING (only when needed)  │   │        │
   │                              │   │        │
   │  scanFiles ─▶ chunker ─▶ embedder ─▶ VectraStore (on disk)
   │  (walk repo) (Babel AST)  (HF local)   (.codebaseqa/index)
   └──────────────────────────────┘   │        │
                                       ▼        ▼
                          ┌──────────────────────────────────┐
                          │ ANSWERING (every question)        │
                          │                                   │
                          │  embed question ─▶ search (top-k) │
                          │        │                          │
                          │        ▼                          │
                          │  buildUserPrompt(context + Q)     │
                          │        │                          │
                          │        ▼                          │
                          │  Claude (streamed) ─▶ your answer │
                          └──────────────────────────────────┘
```

**The key idea of RAG:** an LLM can't hold an entire codebase in its context, and
even if it could, that would be slow and expensive. So we do the *retrieval*
ourselves — find the few most relevant pieces of code using vector similarity —
and only those go to the model. The embedding model turns text into a vector
(a list of numbers) such that *semantically similar* text lands close together in
space. "Where is auth handled?" ends up near the code that does auth, even if it
never uses the word "auth".

---

## Project structure

```
codebase-qa/
├── bin/
│   └── codebase-qa.js         # Global entry point (shebang → runs dist/cli.js)
├── src/
│   ├── cli.ts                 # Commander CLI: commands, auto-index orchestration
│   ├── config.ts              # Central config (reads env + ~/.codebase-qa/.env)
│   │
│   ├── indexer/               # Everything that builds the index
│   │   ├── scanFiles.ts       # Step 1: walk repo, respect .gitignore, filter files
│   │   ├── chunker.ts         # Step 2: Babel AST → one chunk per function/class
│   │   ├── embedder.ts        # Step 3: local HF embeddings + full build pipeline
│   │   └── indexStatus.ts     # Freshness: repo root, index path, change signature
│   │
│   ├── store/
│   │   └── vectorStore.ts     # Swappable vector-store interface + vectra impl
│   │
│   ├── retriever/
│   │   └── search.ts          # Step 4: embed question → similarity search → top-k
│   │
│   ├── agent/                 # Step 5: the Claude answer step
│   │   ├── prompts.ts         # System prompt + context/user-prompt builders
│   │   └── answer.ts          # Calls Claude, streams the grounded answer
│   │
│   └── util/
│       ├── spinner.ts         # Dependency-free status spinner (stderr)
│       └── rateLimit.ts       # Concurrency gate + retry/backoff helpers
│
├── dist/                      # Compiled JS (created by `npm run build`)
├── .env.example               # Documents the global config file
├── package.json
├── tsconfig.json
└── README.md
```

The layout mirrors the pipeline: `indexer/` builds the searchable index,
`store/` persists it, `retriever/` reads it, `agent/` turns retrieved code into
an answer, and `cli.ts` wires it all together.

**Every module is independently runnable** for testing — each file that does real
work has a `if (require.main === module)` block at the bottom, so you can exercise
a single stage in isolation (see [Commands & scripts](#commands--scripts)).

---

## Module-by-module deep dive

### `bin/codebase-qa.js` — the global entry point
A tiny Node script with a `#!/usr/bin/env node` shebang that just
`require("../dist/cli.js")`. This is what `package.json`'s `bin` field maps the
`codebase-qa` command to, so it's available on your `PATH` after `npm link` /
`npm install -g`.

### `src/config.ts` — one place for all settings
Loads `~/.codebase-qa/.env` via `dotenv` and exposes a single frozen `CONFIG`
object. Centralizing config means no scattered `process.env` reads and one
obvious place to see every knob. The important design choice — **not** reading the
target repo's `.env` — lives here.

### `src/indexer/scanFiles.ts` — Step 1: find the files
Recursively walks the repo with Node's `fs`, and decides what to keep:
- Respects the repo's root `.gitignore` (via the `ignore` package) plus a built-in
  list of always-skip junk (`node_modules/`, `dist/`, `*.min.js`, `*.d.ts`, …).
- Filters to source extensions (`.ts/.tsx/.js/.jsx/.mjs/.cjs`).
- Skips symlinks by default (avoids infinite loops), and normalizes all paths to
  forward slashes so the index is stable across OSes.

Returns `{ absPath, relPath }[]`, sorted for deterministic output.

### `src/indexer/chunker.ts` — Step 2: split code intelligently
**This is the hardest and most interesting part.** Good retrieval depends on good
chunks. Splitting a file "every 50 lines" would cut functions in half and destroy
meaning. Instead we parse each file into an **AST** (Abstract Syntax Tree) with
`@babel/parser` and walk it with `@babel/traverse`, emitting one chunk per:

- **function declaration** and **class declaration** (with their leading JSDoc
  comment included — comments are great retrieval signal);
- **top-level `const`** that holds a function, an arrow function, or a
  call-wrapped handler like `const login = asyncHandler(async () => {…})`;
- **object-literal methods**, e.g. `const AuthController = { login: asyncHandler(...) }`
  becomes an `AuthController.login` chunk — a real-world Express pattern that
  naive chunkers miss entirely;
- **CommonJS exports** like `module.exports = function () {}`.

Anything left over at the top level (imports, constants, types) becomes a single
`<module>` chunk, so **no code goes unindexed** — even a file that's nothing but
constants is still represented. Chunks over 150 lines are flagged `⚠ LARGE`.

Handling these messy real-world patterns is why we use a parser instead of regex:
the AST knows what's actually a function no matter how it's wrapped.

### `src/indexer/embedder.ts` — Step 3: text → vectors, locally
Turns each chunk into a 384-dimension vector using `@huggingface/transformers`
(transformers.js) running the `all-MiniLM-L6-v2` model **on your machine**. Key
points:
- The library is ESM-only and this project is CommonJS, so it's loaded via a lazy
  `await import(...)` that's cached — the model loads once per process.
- We embed a small **header** in front of each chunk's code
  (`File: … / Symbol: … (kind)`) which measurably improves retrieval by giving the
  vector lexical anchors.
- `buildIndex()` is the full Step 1→3 pipeline: scan → chunk → embed → reset store
  → bulk insert. It reports progress through the shared spinner.

### `src/store/vectorStore.ts` — persistence behind an interface
Defines a small `VectorStore` **interface** (`reset`, `insertMany`, `query`,
`size`) and a `VectraStore` implementation backed by `vectra` — a local JSON
vector index (think "SQLite for embeddings"). Programming to the interface means
we could swap in Pinecone or another store later **without touching the rest of
the code**. `insertMany` wraps all writes in one `beginUpdate/endUpdate` so the
index file is rewritten once, not per item.

### `src/indexer/indexStatus.ts` — knowing when to rebuild
The glue that makes auto-indexing invisible:
- `resolveRepoRoot()` — walks up for a `.git` dir (else uses the cwd) so the index
  attaches to the whole project.
- `computeSignature()` — a fast SHA-1 fingerprint of every source file's
  path + size + mtime. If any file changes, the fingerprint changes.
- `readSignature`/`writeManifest` — store that fingerprint next to the index; the
  CLI rebuilds only when the stored and current signatures differ.
- `writeGitignore()` — drops a `.codebaseqa/.gitignore` (`*`) so the index never
  pollutes the user's git history.

### `src/retriever/search.ts` — Step 4: find relevant code
Embeds the **question** with the same model used for the chunks (so they live in
the same vector space), then asks the store for the top-k nearest chunks. Small by
design — retrieval is just "embed + query".

### `src/agent/prompts.ts` — the RAG guardrails
Holds the `SYSTEM_PROMPT` that enforces the core RAG contract: *answer only from
the provided context, cite `file » symbol`, and admit gaps instead of
hallucinating.* `buildContext()` formats the retrieved chunks (with headers and
fenced code) and `buildUserPrompt()` assembles the final user turn.

### `src/agent/answer.ts` — Step 5: ask Claude
Ties retrieval to the model. It:
- fails fast with a clear message if `ANTHROPIC_API_KEY` is missing;
- retrieves context, builds the prompt, and **streams** the answer (streaming
  avoids HTTP timeouts on long replies and lets tokens print live);
- only enables Claude's *adaptive thinking* for models that support it
  (Opus 4.6+/Sonnet 5/Fable) — Haiku would reject it with a 400, so it's gated;
- relies on the SDK's `maxRetries` to back off on 429/5xx automatically.

### `src/util/spinner.ts` — a pleasant wait
A tiny, dependency-free spinner that animates a single status line on **stderr**
(so a redirected `> answer.txt` stays clean). It shows each stage — *Loading
model… / Embedding 32/54… / Thinking… (claude-haiku-4-5)* — and clears itself the
instant Claude's first token arrives. On a non-TTY (piped/CI) it degrades to plain
lines.

### `src/util/rateLimit.ts` — resilience toolkit
A `RateLimiter` (concurrency + minimum-interval gate) and `withRetry` (exponential
backoff + jitter that honors `Retry-After` and retries transient
network/undici errors). Rate limiting was a core requirement of the project; local
embeddings removed the need on the indexing side, so this mainly documents the
retry strategy for the Claude side (where the SDK's own `maxRetries` now does the
heavy lifting).

### `src/cli.ts` — the conductor
The `commander` program. Defines two commands — `ask` (the default) and `index` —
and the `ensureIndex()` logic that checks freshness and rebuilds only when needed
before answering. It orchestrates the spinner stages and prints the "sources used"
footer.

---

## Why these libraries

Every dependency earns its place:

| Library                    | Role                | Why this one                                                                                     |
| -------------------------- | ------------------- | ------------------------------------------------------------------------------------------------ |
| `@babel/parser` + `traverse` + `types` | Code chunking | Battle-tested JS/TS parser. An AST is the only reliable way to split code by function/class regardless of how it's written. |
| `@huggingface/transformers` | Local embeddings   | Runs the embedding model **on-device**: free, offline, no API key, no rate limits. Chosen over `@xenova/transformers` because it keeps the native `sharp` image lib optional/lazy (avoids an install-time binary download that fails on some networks). |
| `vectra`                   | Vector store        | A zero-infra local vector index (JSON on disk). Perfect for a per-repo CLI — no database to run, no cloud account. |
| `@anthropic-ai/sdk`        | The answer step     | Official Claude SDK: streaming, adaptive thinking, and automatic retry/backoff on 429/5xx.       |
| `commander`                | CLI framework       | The standard for Node CLIs — declarative commands, args, options, help.                          |
| `ignore`                   | `.gitignore` rules  | Implements gitignore semantics exactly, so we skip the same files git does.                       |
| `dotenv`                   | Config loading      | Reads the global `~/.codebase-qa/.env`; won't override real env vars.                            |
| `typescript` / `tsx`       | Language / dev runner | Type safety across the pipeline; `tsx` runs any file directly for quick testing.               |

> **Heads-up on `package.json`:** a few dependencies (`@pinecone-database/pinecone`,
> `chalk`, `glob`, `tiktoken`) were added while exploring options but are **not
> wired into the current code** — Pinecone is a possible future `VectorStore`,
> the spinner uses raw ANSI instead of `chalk`, file walking uses `fs` instead of
> `glob`, and token counting isn't needed yet. They can be pruned.

---

## Design decisions & trade-offs

- **Local embeddings over a hosted API.** We originally tried a paid embedding API
  but its free tier (3 requests/min) made bulk indexing unusable, and it added a
  second API key and a rate-limit problem. Running `all-MiniLM-L6-v2` locally is
  free, private, and has no limits. The trade-off: a one-time ~80 MB model
  download and slightly lower embedding quality than a large hosted model — a good
  deal for code Q&A.

- **AST chunking over fixed-size chunking.** More code and more edge cases, but
  chunks that correspond to real units (functions, classes, handlers) retrieve far
  better and give the model clean, complete context.

- **Haiku by default.** The cheapest/fastest Claude tier is the default
  (`ANSWER_MODEL=claude-haiku-4-5`) and the "Thinking…" line prints the model name
  so it's transparent which tier is running — nothing silently escalates to a
  pricier model. You can opt into Sonnet/Opus per your needs via the env var.

- **Per-user config, never the repo's `.env`.** A global tool that slurped secrets
  out of whatever project you happen to `cd` into would be both wrong (unrelated
  secrets) and broken (misses your key). Config is explicitly user-scoped.

- **Swappable `VectorStore` interface.** The rest of the app depends on the
  interface, not on `vectra`, so migrating to a hosted vector DB later is a
  one-file change.

- **Automatic, invisible indexing.** A file-signature check means users never run
  an "index" step manually or worry about stale results — it just rebuilds when the
  code changes.

- **Stream to stdout, status to stderr.** The answer goes to stdout (pipeable,
  redirectable) while all progress/spinner output goes to stderr, so
  `codebase-qa "…" > answer.md` produces a clean file.

---

## Commands & scripts

### The CLI

```bash
codebase-qa                       # open an INTERACTIVE chat (like Claude Code)
codebase-qa chat                  # same thing, explicit
codebase-qa "<question>"          # one-shot ask; auto-indexes as needed
codebase-qa "<question>" -k 10    # retrieve 10 chunks instead of the default 6
codebase-qa "<question>" --reindex# force a rebuild before answering
codebase-qa "<question>" --forget # start a fresh conversation (drop context)
codebase-qa index                 # build/refresh the index without asking
codebase-qa index --force         # rebuild even if it looks up to date
codebase-qa forget                # clear this terminal's conversation context
```

### Interactive chat (like Claude Code)

Run `codebase-qa` with **no question** to open a chat session: the repo is
indexed once, the embedding model stays loaded, and you ask questions in a loop
without re-launching. Context is remembered for the whole session.

```
› what does the chunker do?
The chunker parses each file into an AST …
› which file is that in?
`src/indexer/chunker.ts` …
› exit
```

Inside the chat: type `exit`/`quit` or press **Ctrl-C** to quit, and `forget`
to clear the conversation and start fresh.

### Conversation memory (per terminal)

Follow-up questions in the **same terminal** remember the earlier exchange, so
you can ask naturally:

```bash
codebase-qa "what does the chunker do?"
codebase-qa "which file is that in?"        # "that" = the chunker
codebase-qa "summarize your previous answer" # remembers the thread
```

- The context is scoped to the terminal via the **parent shell's PID**, so a
  different terminal (or a different repo) is an independent conversation.
- It lives in the OS temp dir (`<tmp>/codebase-qa/sessions/`) and is **cleared
  when you close the terminal** — the next run garbage-collects sessions whose
  shell is gone. It also expires after 6 hours of inactivity, and only the last
  6 turns are kept (bounds prompt size/cost).
- Each question still retrieves a fresh set of code chunks; history is only used
  to resolve references like "it" or "the previous answer".
- Use `--forget` (on a question) or the `forget` command to start clean.

### npm scripts (development)

Each script runs one pipeline stage directly with `tsx`, thanks to the
`require.main === module` test runners:

```bash
npm run dev     "<question>"       # run the CLI from source (no build)
npm run scan    <repoPath>         # Step 1: list the files that would be indexed
npm run chunk   <file> [--code]    # Step 2: show the chunks for one file
npm run index   <repoPath>         # Steps 1-3: build the index for a repo
npm run search  "<question>" [k]   # Step 4: show the top-k retrieved chunks
npm run ask     "<question>"       # Step 5: full retrieve + answer
npm run build                      # compile TypeScript to dist/
```

---

## The `.codebaseqa/` directory

The first time you ask about a repo, the tool creates `<repoRoot>/.codebaseqa/`:

```
.codebaseqa/
├── .gitignore        # contains "*", so this whole folder is never committed
├── manifest.json     # { signature, builtAt } — used for the freshness check
└── index/            # the vectra vector index (vectors + chunk metadata)
```

It's safe to delete — it will simply be rebuilt on your next question.

---

## Limitations & future work

- **Only the root `.gitignore` is honored**, not nested ones. Covers the vast
  majority of repos.
- **Large chunks aren't split** — functions over 150 lines are flagged but embedded
  whole, and the embedding model truncates input at ~256 tokens, so very large
  functions lose tail context. Sub-splitting large chunks is the natural next step.
- **JS/TS only.** The chunker is Babel-based; other languages fall back to nothing
  (they're simply not scanned). A tree-sitter backend could add more languages.
- **Conversation memory is per-terminal and short-lived** by design — it does
  not persist across terminals or reboots (see "Conversation memory" above).
- Unused dependencies (see the note above) could be pruned from `package.json`.
#   c o d e b a s e - q a - c l i  
 
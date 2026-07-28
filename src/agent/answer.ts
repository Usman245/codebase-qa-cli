import Anthropic from "@anthropic-ai/sdk";
import { CONFIG } from "../config";
import { search } from "../retriever/search";
import { SearchHit } from "../store/vectorStore";
import { SYSTEM_PROMPT, buildUserPrompt } from "./prompts";
import { ui } from "../util/spinner";
import type { Turn } from "./session";


// Use Anthropic directly for answer generation (no OpenRouter dependency in
// this step). maxRetries lets the SDK back off and retry 429/5xx automatically.
function getClient(): Anthropic {
  return new Anthropic({
    apiKey: CONFIG.anthropicApiKey,
    maxRetries: 5,
  });
}

export interface AnswerResult {
  answer: string;
  hits: SearchHit[];
}

export interface AnswerOptions {
  topK?: number;
  indexDir?: string;
  /** Prior Q&A from this terminal session, for conversational follow-ups. */
  history?: Turn[];
  /** Called with each streamed text delta (for live CLI output). */
  onText?: (delta: string) => void;
}

/**
 * Step 5 — the answer step. Retrieve the top-k relevant chunks, build a grounded
 * prompt, and stream the model's answer. Streaming avoids HTTP timeouts on long
 * answers and lets the CLI print tokens as they arrive.
 */
export async function answerQuestion(
  question: string,
  opts: AnswerOptions = {}
): Promise<AnswerResult> {
  if (!CONFIG.anthropicApiKey) {
    throw new Error(
      "ANTHROPIC_API_KEY is not set. Set it in your environment " +
        "(export ANTHROPIC_API_KEY=…) or in ~/.codebase-qa/.env before asking questions."
    );
  }

  ui.start("Searching the codebase…");
  const hits = await search(question, {
    topK: opts.topK ?? CONFIG.answerTopK,
    indexDir: opts.indexDir,
  });

  // System prompt, then prior turns replayed as plain user/assistant messages
  // (no re-attached context — cheap), then the current grounded question.
  const messages: Anthropic.MessageParam[] = [
    ...(opts.history ?? []).flatMap(
      (t): Anthropic.MessageParam[] => [
        { role: "user", content: t.q },
        { role: "assistant", content: t.a },
      ]
    ),
    { role: "user", content: buildUserPrompt(question, hits) },
  ];

  ui.update(`Thinking… (${CONFIG.answerModel})`);
  const client = getClient();

  const stream = await client.messages.create({
    model: CONFIG.answerModel,
    max_tokens: CONFIG.answerMaxTokens,
    system: SYSTEM_PROMPT,
    messages,
    stream: true,
  });

  let answer = "";
  let cleared = false;
  try {
    for await (const event of stream) {
      const delta =
        event.type === "content_block_delta" &&
        event.delta.type === "text_delta"
          ? event.delta.text
          : "";
      if (!delta) continue;
      // Clear the spinner the moment the first token arrives.
      if (!cleared) {
        ui.stop();
        cleared = true;
      }
      answer += delta;
      opts.onText?.(delta);
    }
  } finally {
    // Ensure the spinner is never left spinning (e.g. an error before any text).
    ui.stop();
  }

  return { answer, hits };
}

// --- Manual test runner: `npx tsx src/agent/answer.ts "<question>"` -----------
if (require.main === module) {
  const question = process.argv.slice(2).join(" ").trim();
  if (!question) {
    console.error('usage: tsx src/agent/answer.ts "<question>"');
    process.exit(1);
  }

  console.error(`\nQ: ${question}\n`);
  answerQuestion(question, { onText: (d) => process.stdout.write(d) })
    .then(({ hits }) => {
      console.error("\n\n--- sources used ---");
      hits.forEach((h, i) =>
        console.error(
          `[${i + 1}] ${h.chunk.relPath} » ${h.chunk.name} ` +
            `(${h.chunk.kind}, L${h.chunk.startLine}-${h.chunk.endLine}, score ${h.score.toFixed(3)})`
        )
      );
    })
    .catch((err) => {
      console.error("\nAnswer failed:", err.message);
      process.exit(1);
    });
}

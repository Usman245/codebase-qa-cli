import type { SearchHit } from "../store/vectorStore";

/**
 * System prompt for the answer step. The core constraint of RAG: answer ONLY
 * from the retrieved context, cite sources, and admit when the context is
 * insufficient rather than hallucinating code.
 */
export const SYSTEM_PROMPT = `You are a codebase Q&A assistant. You answer questions about ONE specific code repository, using ONLY the code context provided in the user's message.

Rules:
- Ground every statement about the code in the provided context. Never invent files, functions, imports, or behavior that are not shown in the context.
- When you reference code, cite the file path and symbol, e.g. \`src/controllers/auth.controller.js\` » AuthController.login.
- If the provided context does not contain enough to answer, say so plainly and suggest what to search for next — do not guess or fill gaps from general knowledge.
- Be concise and concrete. Quote short snippets from the context when they make the answer clearer.
- This may be a multi-turn conversation: earlier questions and your earlier answers can appear before the current one. Use them to resolve references like "that function", "it", or "your previous answer" — a fresh set of code chunks is retrieved for each new question.`;

/** Format the retrieved chunks into a single context block for the prompt. */
export function buildContext(hits: SearchHit[]): string {
  if (hits.length === 0) {
    return "(no relevant code was found in the index)";
  }
  return hits
    .map((h, i) => {
      const c = h.chunk;
      const header = `[${i + 1}] ${c.relPath} » ${c.name} (${c.kind}, lines ${c.startLine}-${c.endLine}, score ${h.score.toFixed(3)})`;
      return `${header}\n\`\`\`\n${c.code}\n\`\`\``;
    })
    .join("\n\n");
}

/** Build the user turn: retrieved context, then the question. */
export function buildUserPrompt(question: string, hits: SearchHit[]): string {
  return [
    "Here are the most relevant code chunks retrieved from the repository:",
    "",
    buildContext(hits),
    "",
    "---",
    "",
    `Question: ${question}`,
    "",
    "Answer using only the context above.",
  ].join("\n");
}

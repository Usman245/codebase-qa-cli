import fs from "fs";
import path from "path";

/**
 * Post-index step: make sure the repo's own root `.gitignore` excludes the
 * `.codebaseqa/` index folder, so a user's `git add`/`git push` never ships the
 * local index. This runs after embedding, once per build.
 *
 * It's idempotent — if `.codebaseqa` is already ignored (in any common form),
 * it does nothing. It appends to an existing `.gitignore`, or creates one.
 */

const ENTRY = ".codebaseqa/";
const TARGET = ".codebaseqa";

export interface GitignoreResult {
  /** Absolute path of the .gitignore that was checked/updated. */
  path: string;
  /** True if we wrote to the file this run. */
  changed: boolean;
  /** True if the .gitignore file did not exist and we created it. */
  created: boolean;
}

/** Does this .gitignore already ignore the `.codebaseqa` folder? */
function alreadyIgnored(content: string): boolean {
  return content.split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return false;
    // Normalize forms like `/​.codebaseqa`, `.codebaseqa/`, `.codebaseqa` to a
    // bare name for comparison. Also match a `**/.codebaseqa` glob.
    const bare = trimmed
      .replace(/^\/+/, "")
      .replace(/\/+$/, "")
      .replace(/^\*\*\//, "");
    return bare === TARGET;
  });
}

/**
 * Ensure `<repoRoot>/.gitignore` ignores the local index folder.
 * Returns what it did (useful for logging/tests).
 */
export function ignoreIndexInRepo(repoRoot: string): GitignoreResult {
  const gitignorePath = path.join(repoRoot, ".gitignore");
  const exists = fs.existsSync(gitignorePath);

  if (exists) {
    const content = fs.readFileSync(gitignorePath, "utf8");
    if (alreadyIgnored(content)) {
      return { path: gitignorePath, changed: false, created: false };
    }
    // Append cleanly: guarantee a trailing newline on the existing content
    // first, so we never glue our entry onto the last line.
    const prefix = content.length && !content.endsWith("\n") ? "\n" : "";
    const block = `${prefix}\n# codebase-qa local index (auto-added)\n${ENTRY}\n`;
    fs.appendFileSync(gitignorePath, block);
    return { path: gitignorePath, changed: true, created: false };
  }

  // No .gitignore yet — create one with just our entry.
  fs.writeFileSync(
    gitignorePath,
    `# codebase-qa local index (auto-added)\n${ENTRY}\n`
  );
  return { path: gitignorePath, changed: true, created: true };
}

// --- Manual test runner: `npx tsx src/indexer/gitignoreAgent.ts [repoPath]` ----
if (require.main === module) {
  const target = path.resolve(process.argv[2] ?? process.cwd());
  const result = ignoreIndexInRepo(target);
  if (result.created) {
    console.error(`Created ${result.path} with "${ENTRY}"`);
  } else if (result.changed) {
    console.error(`Added "${ENTRY}" to ${result.path}`);
  } else {
    console.error(`"${TARGET}" already ignored in ${result.path} — no change`);
  }
}

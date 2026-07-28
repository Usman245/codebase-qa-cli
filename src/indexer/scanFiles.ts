import fs from "fs";
import path from "path";
import ignore, { Ignore } from "ignore";
import {
  DEFAULT_SOURCE_EXTENSIONS,
  DEFAULT_SOURCE_FILENAMES,
  matchesIndexedFile,
  normalizeExtensions,
  normalizeFilenames,
} from "./languageSupport";

export interface ScannedFile {
  /** Absolute path on disk. */
  absPath: string;
  /** Path relative to the repo root, always using forward slashes. */
  relPath: string;
}

export interface ScanOptions {
  /** File extensions to include (with or without leading dot). */
  extensions?: string[];
  /** Exact filenames to include, even if they have no useful extension. */
  filenames?: string[];
  /** Extra ignore patterns (gitignore syntax) layered on top of .gitignore. */
  extraIgnores?: string[];
  /** Follow symbolic links while walking. Off by default to avoid cycles. */
  followSymlinks?: boolean;
}

// Always skipped, regardless of what .gitignore says. These are dirs/files that
// are never useful for code Q&A and would otherwise bloat the index.
const DEFAULT_IGNORES = [
  "node_modules/",
  ".git/",
  "dist/",
  "build/",
  "out/",
  "coverage/",
  ".next/",
  ".nuxt/",
  ".turbo/",
  ".cache/",
  ".vercel/",
  "*.min.js",
  "*.bundle.js",
  "*.d.ts",
];

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

/**
 * Build a gitignore matcher seeded with our default ignores plus the repo's
 * root .gitignore. NOTE: nested .gitignore files are not yet honored — only the
 * one at the repo root. That covers the overwhelming majority of real repos.
 */
function buildIgnore(root: string, extraIgnores: string[]): Ignore {
  const ig = ignore();
  ig.add(DEFAULT_IGNORES);

  const gitignorePath = path.join(root, ".gitignore");
  if (fs.existsSync(gitignorePath)) {
    ig.add(fs.readFileSync(gitignorePath, "utf8"));
  }

  if (extraIgnores.length) ig.add(extraIgnores);
  return ig;
}

/**
 * Walk a repository and return the source files worth indexing.
 * Respects .gitignore, skips the usual junk dirs, and filters by extension.
 */
export function scanFiles(
  repoPath: string,
  options: ScanOptions = {}
): ScannedFile[] {
  const root = path.resolve(repoPath);

  const stat = fs.existsSync(root) ? fs.statSync(root) : null;
  if (!stat || !stat.isDirectory()) {
    throw new Error(`scanFiles: not a directory: ${root}`);
  }

  const extensions = normalizeExtensions(
    options.extensions ?? DEFAULT_SOURCE_EXTENSIONS
  );
  const filenames = normalizeFilenames(
    options.filenames ?? DEFAULT_SOURCE_FILENAMES
  );
  const ig = buildIgnore(root, options.extraIgnores ?? []);
  const results: ScannedFile[] = [];

  function walk(dir: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // unreadable directory — skip quietly
    }

    for (const entry of entries) {
      const absPath = path.join(dir, entry.name);
      const relPath = toPosix(path.relative(root, absPath));
      if (!relPath) continue;

      const isDir = entry.isDirectory();

      // The `ignore` package matches a directory pattern like `node_modules/`
      // only when the tested path is flagged as a directory via trailing slash.
      const testPath = isDir ? `${relPath}/` : relPath;
      if (ig.ignores(testPath)) continue;

      if (entry.isSymbolicLink() && !options.followSymlinks) continue;

      if (isDir) {
        walk(absPath);
      } else if (entry.isFile()) {
        if (matchesIndexedFile(relPath, extensions, filenames)) {
          results.push({ absPath, relPath });
        }
      }
    }
  }

  walk(root);
  results.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return results;
}

// --- Manual test runner: `npx tsx src/indexer/scanFiles.ts <repoPath>` --------
if (require.main === module) {
  const target = process.argv[2] ?? process.cwd();
  const files = scanFiles(target);
  for (const f of files) {
    console.log(f.relPath);
  }
  console.error(`\n${files.length} files under ${path.resolve(target)}`);
}

import fs from "fs";
import path from "path";
import crypto from "crypto";
import { scanFiles } from "./scanFiles";

export function resolveRepoRoot(start: string = process.cwd()): string {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return path.resolve(start); // reached filesystem root
    dir = parent;
  }
}

export function indexDirFor(repoRoot: string): string {
  return path.join(repoRoot, ".codebaseqa", "index");
}

function manifestPath(indexDir: string): string {
  return path.join(path.dirname(indexDir), "manifest.json");
}

export function computeSignature(repoRoot: string): string {
  const files = scanFiles(repoRoot);
  const hash = crypto.createHash("sha1");
  for (const f of files) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(f.absPath);
    } catch {
      continue;
    }
    hash.update(f.relPath).update("\0").update(String(stat.size));
    hash.update("\0").update(String(Math.round(stat.mtimeMs)));
  }
  return `${files.length}:${hash.digest("hex")}`;
}

export function readSignature(indexDir: string): string | null {
  try {
    const raw = fs.readFileSync(manifestPath(indexDir), "utf8");
    return (JSON.parse(raw) as { signature?: string }).signature ?? null;
  } catch {
    return null;
  }
}

export function writeManifest(indexDir: string, signature: string): void {
  fs.mkdirSync(path.dirname(indexDir), { recursive: true });
  fs.writeFileSync(
    manifestPath(indexDir),
    JSON.stringify({ signature, builtAt: new Date().toISOString() }, null, 2),
  );
}

export function writeGitignore(repoRoot: string): void {
  const dir = path.join(repoRoot, ".codebaseqa");
  fs.mkdirSync(dir, { recursive: true });
  const gi = path.join(dir, ".gitignore");
  if (!fs.existsSync(gi)) fs.writeFileSync(gi, "*\n");
}

import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";

export interface Turn {
  q: string;
  a: string;
}

interface SessionData {
  repoRoot: string;
  updatedAt: string;
  turns: Turn[];
}

const MAX_TURNS = 6;
const TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

function sessionsDir(): string {
  return path.join(os.tmpdir(), "codebase-qa", "sessions");
}

/** The current terminal's id: the parent shell's PID. */
function sessionId(): string {
  return String(process.ppid || process.pid);
}

function fileFor(repoRoot: string): string {
  const key = crypto
    .createHash("sha1")
    .update(repoRoot)
    .digest("hex")
    .slice(0, 8);
  return path.join(sessionsDir(), `${sessionId()}-${key}.json`);
}

/** Is a process with this PID still running? (i.e. is the terminal still open) */
function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    // Signal 0 doesn't kill — it just tests for existence/permission.
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but we can't signal it — still alive.
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/**
 * Remove session files whose owning terminal has closed (dead PID) or that have
 * gone stale. Cheap to run on every invocation; keeps the temp dir tidy.
 */
export function cleanupSessions(): void {
  const dir = sessionsDir();
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return; // no sessions dir yet — nothing to clean
  }
  const now = Date.now();
  for (const name of entries) {
    const match = /^(\d+)-[0-9a-f]{8}\.json$/.exec(name);
    if (!match) continue;
    const full = path.join(dir, name);
    let stale = !pidAlive(Number(match[1]));
    if (!stale) {
      try {
        stale = now - fs.statSync(full).mtimeMs > TTL_MS;
      } catch {
        stale = true;
      }
    }
    if (stale) {
      try {
        fs.unlinkSync(full);
      } catch {
        /* best-effort */
      }
    }
  }
}

/** Load this terminal's prior turns for the given repo (empty if none/expired). */
export function loadSession(repoRoot: string): Turn[] {
  try {
    const data = JSON.parse(
      fs.readFileSync(fileFor(repoRoot), "utf8"),
    ) as SessionData;
    if (Date.now() - Date.parse(data.updatedAt) > TTL_MS) return [];
    return Array.isArray(data.turns) ? data.turns : [];
  } catch {
    return [];
  }
}

/** Append a Q&A turn to this terminal's session (trimming to MAX_TURNS). */
export function saveTurn(repoRoot: string, turn: Turn): void {
  const turns = loadSession(repoRoot);
  turns.push(turn);
  const data: SessionData = {
    repoRoot,
    updatedAt: new Date().toISOString(),
    turns: turns.slice(-MAX_TURNS),
  };
  const file = fileFor(repoRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
}

/** Forget this terminal's context for the given repo. */
export function clearSession(repoRoot: string): void {
  try {
    fs.unlinkSync(fileFor(repoRoot));
  } catch {
    /* already gone */
  }
}

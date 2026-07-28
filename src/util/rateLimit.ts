/**
 * Small, dependency-free rate-limiting toolkit shared by the embedder and
 * (later) the Claude agent: a concurrency + min-interval gate, plus retry with
 * exponential backoff that honors HTTP 429 `Retry-After`.
 */

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Gate that bounds how many async operations run at once and how closely their
 * starts are spaced. Both guards matter for provider RPM limits.
 */
export class RateLimiter {
  private active = 0;
  private waiters: Array<() => void> = [];
  private lastStart = 0;

  constructor(
    private readonly maxConcurrent: number,
    private readonly minIntervalMs = 0
  ) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  private async acquire(): Promise<void> {
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active++;
    const wait = this.lastStart + this.minIntervalMs - Date.now();
    if (wait > 0) await sleep(wait);
    this.lastStart = Date.now();
  }

  private release(): void {
    this.active--;
    const next = this.waiters.shift();
    if (next) next();
  }
}

/** Error carrying an HTTP status and headers, as thrown by our fetch wrappers. */
export interface HttpError extends Error {
  status?: number;
  headers?: Record<string, string>;
}

const RETRYABLE_CODES = new Set([
  // OS-level socket errors
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EPIPE",
  // undici (Node fetch) transport errors — all transient, safe to retry
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

export function isRetryable(err: unknown): boolean {
  const e = err as HttpError & { code?: string; cause?: { code?: string } };
  const status = e?.status;
  if (status === 429 || status === 408) return true;
  if (typeof status === "number" && status >= 500) return true;
  // Network errors: undici puts the code on the error OR on its `.cause`.
  if (e?.code && RETRYABLE_CODES.has(e.code)) return true;
  if (e?.cause?.code && RETRYABLE_CODES.has(e.cause.code)) return true;
  // Bare "fetch failed" TypeError with no status is a transient transport error.
  if (e instanceof TypeError && /fetch failed/i.test(e.message)) return true;
  return false;
}

/** Parse a `Retry-After` header (seconds, or HTTP date) into milliseconds. */
function retryAfterMs(err: unknown): number | null {
  const headers = (err as HttpError)?.headers;
  const raw = headers?.["retry-after"];
  if (!raw) return null;
  const asNum = Number(raw);
  if (!Number.isNaN(asNum)) return asNum * 1000;
  const asDate = Date.parse(raw);
  return Number.isNaN(asDate) ? null : Math.max(0, asDate - Date.now());
}

export interface RetryOptions {
  retries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  onRetry?: (err: unknown, attempt: number, delayMs: number) => void;
}

/** Run `fn`, retrying retryable failures with exponential backoff + jitter. */
export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: RetryOptions = {}
): Promise<T> {
  const retries = opts.retries ?? 5;
  const base = opts.baseDelayMs ?? 500;
  const max = opts.maxDelayMs ?? 20_000;

  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      attempt++;
      if (attempt > retries || !isRetryable(err)) throw err;
      const backoff = Math.min(max, base * 2 ** (attempt - 1));
      const jitter = Math.random() * backoff * 0.25;
      const delay = retryAfterMs(err) ?? backoff + jitter;
      opts.onRetry?.(err, attempt, delay);
      await sleep(delay);
    }
  }
}

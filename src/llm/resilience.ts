/**
 * Small resilience helpers shared by outbound HTTP calls.
 *
 * No dependency: the pilot makes a handful of calls per message, so a retry
 * wrapper plus a timeout is enough. Kept separate from the OpenAI client so the
 * same policy applies to Djubo and WhatsApp clients later.
 */

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export function isRetryable(error: unknown): boolean {
  if (error instanceof HttpError) {
    return (
      error.status === 408 || error.status === 409 || error.status === 429 || error.status >= 500
    );
  }
  if (error instanceof Error) {
    // Network resets, DNS blips and timeouts arrive as plain Errors (or
    // DOMException for aborts) and are worth one more attempt.
    return /fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|socket hang up|aborted|timeout/i.test(
      `${error.name}: ${error.message}`,
    );
  }
  return false;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface RetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  onRetry?: (error: unknown, attempt: number, delayMs: number) => void;
}

/**
 * Retries an operation with exponential backoff and jitter.
 * Only retryable failures are retried; validation errors fail immediately.
 */
export async function withRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const attempts = options.attempts ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 250;
  const maxDelayMs = options.maxDelayMs ?? 4_000;

  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      if (attempt === attempts || !isRetryable(error)) throw error;

      const retryAfter =
        error instanceof HttpError && error.retryAfterMs ? error.retryAfterMs : undefined;
      const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const delayMs = retryAfter ?? Math.round(backoff * (0.75 + Math.random() * 0.5));

      options.onRetry?.(error, attempt, delayMs);
      await sleep(delayMs);
    }
  }

  throw lastError;
}

/** Fetches JSON with a hard timeout. Throws HttpError with a short body excerpt. */
export async function fetchJson<T>(url: string, init: RequestInit, timeoutMs = 20_000): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw new Error(`Request to ${new URL(url).host} failed: ${(error as Error).message}`, {
      cause: error,
    });
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    const retryAfter = Number(response.headers.get('retry-after')) * 1_000;
    throw new HttpError(
      response.status,
      `${new URL(url).host} returned ${response.status}: ${body.slice(0, 300)}`,
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
    );
  }

  return (await response.json()) as T;
}

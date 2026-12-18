export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
export type Sleep = (ms: number) => Promise<void>;

export const defaultSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export interface RetryOptions {
  fetch?: FetchLike;
  sleep?: Sleep;
  /** Retries after the first attempt. */
  retries?: number;
  /** Base delay for 5xx and network errors, doubled on each retry. */
  baseDelayMs?: number;
  /** Upper bound for a Retry-After wait, so one call cannot outlive the function. */
  maxRetryAfterMs?: number;
}

/**
 * fetch with retries: on 429 waits for Retry-After, on 5xx and network errors
 * backs off exponentially. Any other response is returned as is.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  options: RetryOptions = {},
): Promise<Response> {
  const {
    fetch: doFetch = fetch,
    sleep = defaultSleep,
    retries = 3,
    baseDelayMs = 500,
    maxRetryAfterMs = 65_000,
  } = options;

  for (let attempt = 0; ; attempt++) {
    let response: Response | undefined;
    let error: unknown;
    try {
      response = await doFetch(url, init);
    } catch (err) {
      error = err;
    }

    const retryable = error !== undefined || response!.status === 429 || response!.status >= 500;
    if (!retryable) return response!;
    if (attempt >= retries) {
      if (response) return response;
      throw error;
    }

    let delay = baseDelayMs * 2 ** attempt;
    if (response?.status === 429) {
      const retryAfter = Number(response.headers.get("retry-after"));
      delay = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000 * (attempt + 1);
      delay = Math.min(delay, maxRetryAfterMs);
    }
    await response?.body?.cancel().catch(() => {});
    await sleep(delay);
  }
}

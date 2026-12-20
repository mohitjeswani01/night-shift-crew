export type HttpFetch = typeof fetch;
export type SleepFn = (ms: number) => Promise<void>;

export class HttpApiError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, url: string, body: string) {
    super(`HTTP ${String(status)} from ${url}: ${body.slice(0, 300)}`);
    this.name = "HttpApiError";
    this.status = status;
    this.body = body;
  }
}

export interface FetchJsonOptions {
  readonly fetchFn?: HttpFetch;
  readonly sleep?: SleepFn;
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
}

const defaultSleep: SleepFn = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function retryDelayMs(
  response: Response,
  attempt: number,
  baseDelayMs: number
): number {
  const header = response.headers.get("retry-after");
  if (header !== null) {
    const seconds = Number.parseInt(header.trim(), 10);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, 30_000);
    }
  }
  return baseDelayMs * 2 ** attempt;
}

/**
 * Fetch a JSON endpoint with bounded rate-limit (429/503) retries.
 */
export async function fetchJsonWithRetry<T>(
  url: string,
  init: RequestInit = {},
  options: FetchJsonOptions = {}
): Promise<T> {
  const fetchFn = options.fetchFn ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const maxRetries = options.maxRetries ?? 2;
  const baseDelayMs = options.baseDelayMs ?? 500;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const response = await fetchFn(url, init);
    if (response.ok) {
      return (await response.json()) as T;
    }

    const retryable = response.status === 429 || response.status === 503;
    if (retryable && attempt < maxRetries) {
      await sleep(retryDelayMs(response, attempt, baseDelayMs));
      continue;
    }

    const body = await response.text();
    throw new HttpApiError(response.status, url, body);
  }

  throw new Error(`Exhausted retries fetching ${url}`);
}


const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function fullJitter(baseDelayMs: number, maxDelayMs: number, retriesAttempted: number): number {
  return Math.random() * Math.min(maxDelayMs, baseDelayMs * 2 ** retriesAttempted)
}

function isSuccess(statusCode: number): boolean {
  return statusCode >= 200 && statusCode <= 299
}

function isRetriable(statusCode: number): boolean {
  return statusCode == 408 || statusCode == 429
    || statusCode == 500 || statusCode == 502 || statusCode == 503 || statusCode == 504;
}

// setTimeout fires immediately for a longer delay
const MAX_TIMER_MS = 2 ** 31 - 1;

// The HTTP date formats (RFC 9110). Date.parse alone also accepts values like "-5",
// and reads the asctime format as local time.
const HTTP_DATE = /^[A-Z][a-z]+, \d\d[ -][A-Z][a-z]{2}[ -](\d{4}|\d\d) \d\d:\d\d:\d\d GMT$/;
const ASCTIME_DATE = /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d \d{4}$/;

/**
 * Parses a Retry-After value (seconds or an HTTP date) into milliseconds: 0 for a
 * past date, undefined if missing or invalid.
 */
function parseRetryAfter(value: unknown): number | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const text = value.trim();
  if (/^\d+$/.test(text)) {
    return Number(text) * 1000;
  }
  let time = NaN;
  if (HTTP_DATE.test(text)) {
    time = Date.parse(text);
  } else if (ASCTIME_DATE.test(text)) {
    time = Date.parse(`${text} GMT`);
  }
  return Number.isNaN(time) ? undefined : Math.max(time - Date.now(), 0);
}

/**
 * Adds up to 10% jitter to a requested wait, without exceeding maxDelayMs. A wait
 * of maxDelayMs or more becomes 90-100% of it.
 */
function retryAfterDelay(retryAfterMs: number, maxDelayMs: number): number {
  const maxMs = Math.min(maxDelayMs, MAX_TIMER_MS);
  if (retryAfterMs >= maxMs) {
    return maxMs - Math.random() * maxMs / 10;
  }
  return retryAfterMs + Math.random() * Math.min(retryAfterMs / 10, maxMs - retryAfterMs);
}

export { sleep, fullJitter, isSuccess, isRetriable, parseRetryAfter, retryAfterDelay };

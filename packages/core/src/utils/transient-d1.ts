import { isDatabaseError } from "@scalius/database/errors";

export const DEFAULT_D1_RETRY_DELAYS_MS = [150, 350, 750] as const;

/**
 * The database was overloaded, restarted or cut off (the adapter's
 * `unavailable`): worth a short retry of a read, or of a write that ends the
 * same when it runs twice, since a lost answer may belong to a saved write.
 */
export function isTransientD1Error(error: unknown): boolean {
  return isDatabaseError(error, "unavailable");
}

export async function wait(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function retryTransientD1<T>(
  operation: (attempt: number) => Promise<T> | T,
  options: {
    delaysMs?: readonly number[];
    onRetry?: (error: unknown, attempt: number, delayMs: number) => void;
  } = {},
): Promise<T> {
  const delaysMs = options.delaysMs ?? DEFAULT_D1_RETRY_DELAYS_MS;
  let lastError: unknown;

  for (let attempt = 0; attempt <= delaysMs.length; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      const delayMs = delaysMs[attempt];
      if (!isTransientD1Error(error) || delayMs === undefined) break;
      options.onRetry?.(error, attempt, delayMs);
      await wait(delayMs);
    }
  }

  throw lastError;
}

/**
 * A write that may safely run twice (its claim guards it) and whose loss would
 * repeat a send: tried again after any failure, a lost connection included.
 */
export async function retryIdempotentWrite<T>(write: () => Promise<T>): Promise<T> {
  for (const delayMs of [50, 250]) {
    try {
      return await write();
    } catch {
      await wait(delayMs);
    }
  }
  return write();
}

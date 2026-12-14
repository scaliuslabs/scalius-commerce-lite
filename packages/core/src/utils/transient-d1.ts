import { isDatabaseError } from "@scalius/database/errors";

export const DEFAULT_D1_RETRY_DELAYS_MS = [150, 350, 750] as const;

/** The database was overloaded or unreachable (the adapter's `unavailable`): worth a short retry. */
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

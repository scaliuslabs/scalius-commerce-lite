/** A signal that aborts with the first of `signals`. Not `AbortSignal.any`: Safari before 17.4 and Chrome before 116 do not have it. */
export function anySignal(signals: (AbortSignal | undefined)[]): AbortSignal {
  const any = new AbortController();
  for (const each of signals) {
    const abort = () => any.abort(each!.reason);
    if (each?.aborted) abort();
    else each?.addEventListener("abort", abort, { signal: any.signal });
  }
  return any.signal;
}

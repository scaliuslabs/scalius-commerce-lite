/**
 * Something he said "not now" to, by its name, in this browser: a line that
 * told him once stays away until there is something else to tell.
 */
import { useSyncExternalStore } from "react";

const KEY = "scalius:not-now";
/** What is remembered, newest first; an older one has nothing left to say. */
const KEPT = 20;
const listeners = new Set<() => void>();

function read(): string {
  try {
    return window.localStorage.getItem(KEY) ?? "[]";
  } catch {
    return "[]";
  }
}

export function useDismissed(name: string | null): [away: boolean, putAway: () => void] {
  const stored = useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, read, () => "[]");
  const names = JSON.parse(stored) as string[];
  return [name !== null && names.includes(name), () => {
    if (name === null) return;
    try {
      window.localStorage.setItem(KEY, JSON.stringify([name, ...names.filter((each) => each !== name)].slice(0, KEPT)));
    } catch {
      // A browser that stores nothing asks again next time.
    }
    for (const listener of listeners) listener();
  }];
}

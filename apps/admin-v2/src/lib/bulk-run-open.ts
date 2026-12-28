import { CUT_SHORT_KEY } from "./bulk-selection";

/**
 * The page sends each slice, so a run ends with it: while `run` works the
 * browser asks before the page closes, and a page closed anyway leaves a
 * note of how far it was. Kept off the component: the run goes on when the
 * merchant opens another screen of the dashboard.
 */
export async function whileOpen<T>(progress: () => { label: string; done: number }, run: () => Promise<T>): Promise<T> {
  const ask = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = "";
  };
  const note = () => {
    try { localStorage.setItem(CUT_SHORT_KEY, JSON.stringify(progress())); } catch { /* No storage: nothing to say later. */ }
  };
  // The browser kept the page after all: the run goes on.
  const back = () => {
    try { localStorage.removeItem(CUT_SHORT_KEY); } catch { /* As above. */ }
  };
  window.addEventListener("beforeunload", ask);
  window.addEventListener("pagehide", note);
  window.addEventListener("pageshow", back);
  try {
    return await run();
  } finally {
    window.removeEventListener("beforeunload", ask);
    window.removeEventListener("pagehide", note);
    window.removeEventListener("pageshow", back);
  }
}

/** Takes the note of a run a closed page cut short, once. */
export function takeCutShort(): { label: string; done: number } | null {
  try {
    const kept = JSON.parse(localStorage.getItem(CUT_SHORT_KEY) ?? "null") as { label?: unknown; done?: unknown } | null;
    localStorage.removeItem(CUT_SHORT_KEY);
    return typeof kept?.label === "string" && typeof kept.done === "number" ? { label: kept.label, done: kept.done } : null;
  } catch {
    return null;
  }
}

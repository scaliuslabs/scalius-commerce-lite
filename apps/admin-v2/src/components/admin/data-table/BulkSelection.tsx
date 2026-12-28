import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { runMatching, type MatchingSlice, type MatchingTotals } from "~/lib/bulk-selection";
import { toast } from "~/lib/toast";
import { useMessages } from "~/i18n";
import { resourceMessages } from "~/i18n/resource";

/** What a list's bulk buttons get besides the target: a runner that shows progress in the bulk bar. */
export interface BulkRun {
  /** Runs a matching action slice by slice with its progress in the bulk bar; resolves with the totals. */
  matching: (label: string, slice: (cursor: string | undefined) => Promise<MatchingSlice>) => Promise<MatchingTotals>;
}

/** The run a closing page cut short, kept for the next list to report. */
const CUT_SHORT_KEY = "scalius:bulk-run-cut-short";

/**
 * The page sends each slice, so a run ends with it: while `run` works the
 * browser asks before the page closes, and a page closed anyway leaves a
 * note of how far it was. Kept off the component: the run goes on when the
 * merchant opens another screen of the dashboard.
 */
async function whileOpen<T>(progress: () => { label: string; done: number }, run: () => Promise<T>): Promise<T> {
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
function takeCutShort(): { label: string; done: number } | null {
  try {
    const kept = JSON.parse(localStorage.getItem(CUT_SHORT_KEY) ?? "null") as { label?: unknown; done?: unknown } | null;
    localStorage.removeItem(CUT_SHORT_KEY);
    return typeof kept?.label === "string" && typeof kept.done === "number" ? { label: kept.label, done: kept.done } : null;
  } catch {
    return null;
  }
}

/** An "all matching" action's run: how far it is (null when none runs), and Stop. `onSettled` refreshes the list. */
export function useMatchingRun(onSettled?: () => void) {
  const t = useMessages(resourceMessages);
  const [progress, setProgress] = useState<{ label: string; done: number } | null>(null);
  const stopped = useRef(false);
  const settled = useRef(onSettled);
  useEffect(() => { settled.current = onSettled; });
  useEffect(() => {
    const cut = takeCutShort();
    if (cut) toast.warning(t("bulkCutShort", { label: cut.label, count: cut.done }), { description: t("bulkCutShortHelp"), duration: Infinity });
    // Once, as the list opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const matching = useCallback<BulkRun["matching"]>(async (label, slice) => {
    stopped.current = false;
    let now = { label, done: 0 };
    setProgress(now);
    try {
      return await whileOpen(() => now, () => runMatching(slice, (totals) => {
        now = { label, done: totals.processed + totals.skipped };
        setProgress(now);
      }, () => stopped.current));
    } finally {
      setProgress(null);
      settled.current?.();
    }
  }, []);
  const stop = useCallback(() => { stopped.current = true; }, []);
  return { progress, matching, stop };
}

/** The bulk bar's words: how many rows are ticked, the offer of every match, or how far the run is. */
export function BulkSelectionStatus({ run, selected, total, capped, allMatching, onSelectAllMatching }: {
  run: Pick<ReturnType<typeof useMatchingRun>, "progress" | "stop">;
  selected: number;
  total: number;
  /** The list stopped counting: `total` is a lower bound ("1,000+"). */
  capped: boolean;
  allMatching: boolean;
  /** Absent while there is nothing more to select. */
  onSelectAllMatching?: () => void;
}) {
  const t = useMessages(resourceMessages);
  if (run.progress) {
    return (
      <span className="flex items-center gap-2" role="status" aria-live="polite">
        {t("bulkProgress", { label: run.progress.label, count: run.progress.done })}
        <Button variant="link" onClick={run.stop}>{t("stop")}</Button>
      </span>
    );
  }
  if (allMatching) return <span>{t(capped ? "allMatchingSelectedCapped" : "allMatchingSelected", { count: total })}</span>;
  return (
    <>
      <span>{t("selected", { count: selected })}</span>
      {onSelectAllMatching ? (
        <Button variant="link" onClick={onSelectAllMatching}>
          {t(capped ? "selectAllMatchingCapped" : "selectAllMatching", { count: total })}
        </Button>
      ) : null}
    </>
  );
}

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { runMatching, type MatchingSlice, type MatchingTotals } from "~/lib/bulk-selection";
import { useMessages } from "~/i18n";
import { resourceMessages } from "~/i18n/resource";

/** What a list's bulk buttons get besides the target: a runner that shows progress in the bulk bar. */
export interface BulkRun {
  /** Runs a matching action slice by slice with its progress in the bulk bar; resolves with the totals. */
  matching: (label: string, slice: (cursor: string | undefined) => Promise<MatchingSlice>) => Promise<MatchingTotals>;
}

/** An "all matching" action's run: how far it is (null when none runs), and Stop. `onSettled` refreshes the list. */
export function useMatchingRun(onSettled?: () => void) {
  const [progress, setProgress] = useState<{ label: string; done: number } | null>(null);
  const stopped = useRef(false);
  const settled = useRef(onSettled);
  useEffect(() => { settled.current = onSettled; });
  const matching = useCallback<BulkRun["matching"]>(async (label, slice) => {
    stopped.current = false;
    setProgress({ label, done: 0 });
    try {
      return await runMatching(slice, (totals) => setProgress({ label, done: totals.processed + totals.skipped }), () => stopped.current);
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

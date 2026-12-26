import { Suspense, useState } from "react";

import { Button } from "~/components/ui/button";
import { formatDateTime, useMessages } from "~/i18n";
import { aiAccessMessages } from "~/i18n/settings-ai-access";
import { lazy } from "~/lib/lazy";

const ConfirmDialog = lazy(() => import("~/components/admin/shared/ConfirmDialog").then((module) => ({ default: module.ConfirmDialog })));

/** Exactly this change ran before, and what approving it does now (the API's `ranBefore`). */
export interface RanBefore {
  at: string;
  again: "nothing" | "change" | "money";
}

const AGAIN = { nothing: "changeRanNothing", change: "changeRanAgain", money: "changeRanMoney" } as const;

/** When it ran, and what approving does now: again, a second payment, or nothing. `steps`: how many changes the request holds. */
export function useRanBeforeText(ranBefore: RanBefore | null, steps: number): string | null {
  const t = useMessages(aiAccessMessages);
  if (!ranBefore) return null;
  const time = formatDateTime(new Date(ranBefore.at), { dateStyle: "medium", timeStyle: "short" });
  return `${t(steps > 1 ? "changeRanStepAt" : "changeRanAt", { time })} ${t(AGAIN[ranBefore.again])}`;
}

/** Approve. For money that moved once already it asks a second time, with the amount: no other press here pays twice. */
export function ApproveChange({ ranBefore, steps, amount, saving, disabled, onApprove }: {
  ranBefore: RanBefore | null;
  steps: number;
  amount: string | null;
  saving: boolean;
  disabled: boolean;
  onApprove: () => void;
}) {
  const t = useMessages(aiAccessMessages);
  const text = useRanBeforeText(ranBefore, steps);
  const [asking, setAsking] = useState(false);
  const twice = ranBefore?.again === "money";
  return (
    <>
      <Button type="button" className="w-full sm:w-fit" loading={saving} disabled={disabled} onClick={() => twice ? setAsking(true) : onApprove()}>
        {t("changeApprove")}
      </Button>
      {twice && asking ? (
        <Suspense fallback={null}>
          <ConfirmDialog
            open
            onOpenChange={setAsking}
            title={amount ? t("changeAgainTitle", { amount }) : t("changeAgainTitlePlain")}
            description={text ?? ""}
            confirmLabel={t("changeAgainApprove")}
            onConfirm={() => {
              setAsking(false);
              onApprove();
            }}
          />
        </Suspense>
      ) : null}
    </>
  );
}

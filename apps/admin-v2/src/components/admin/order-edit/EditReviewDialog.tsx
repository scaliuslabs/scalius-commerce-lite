import { CommandKeyNotice } from "~/components/admin/shared/CommandKeyNotice";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { ChoiceField } from "~/components/ui/field";
import { Skeleton } from "~/components/ui/skeleton";
import { useMessages } from "~/i18n";
import { orderEditMessages } from "~/i18n/order-edit";
import type { KeyNotice } from "~/lib/use-command";
import type { MoneyRow, Outcome } from "./edit-outcome";
import { EditWarnings, MoneyRows } from "./EditResult";

/**
 * The last look before an edit is saved: what it means, what changes, what to
 * know, and whether the customer hears of it. It shows the answer as it is
 * now; one that moved while it was open says so and is asked for again.
 */
export function EditReviewDialog({ open, onClose, onSave, orderNumber, outcome, changes, rows, warnings, money, working, saving, moved, refusal, contact, tell, onTell, earlier, unsure, onCheckOrder }: {
  open: boolean;
  onClose: () => void;
  onSave: () => void;
  orderNumber: string;
  outcome: Outcome;
  changes: readonly string[];
  rows: readonly MoneyRow[];
  warnings: readonly string[];
  money: (minor: number) => string;
  /** The answer to what the page shows now is still on its way. */
  working: boolean;
  saving: boolean;
  moved: boolean;
  refusal: string | null;
  /** Where the customer hears of it; null: they left no email or phone. */
  contact: string | null;
  tell: boolean;
  onTell: (tell: boolean) => void;
  /** What is known of an earlier try. */
  earlier: KeyNotice | null;
  /** No answer came to the save just sent, which may have landed: it is sent again as it was, or the order says. */
  unsure: boolean;
  onCheckOrder: () => void;
}) {
  const t = useMessages(orderEditMessages);
  if (unsure) {
    return (
      <Dialog open={open} onOpenChange={(next) => { if (!next && !saving) onCheckOrder(); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("reviewTitle", { number: orderNumber })}</DialogTitle>
            <DialogDescription>{t("noAnswer")}</DialogDescription>
          </DialogHeader>
          <CommandKeyNotice notice={earlier} target="order" />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={saving} onClick={onCheckOrder}>{t("checkOrder")}</Button>
            <Button type="button" loading={saving} onClick={onSave}>{t("tryAgain")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !saving) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("reviewTitle", { number: orderNumber })}</DialogTitle>
          <DialogDescription asChild>
            {working ? (
              <div role="status" className="space-y-2"><span className="sr-only">{t("working")}</span><Skeleton className="h-6 w-3/4" /><Skeleton className="h-5 w-1/2" /></div>
            ) : (
              <div className="space-y-1">
                <p className="font-medium text-foreground">{outcome.title}</p>
                {outcome.detail ? <p>{outcome.detail}</p> : null}
              </div>
            )}
          </DialogDescription>
        </DialogHeader>
        <CommandKeyNotice notice={earlier} target="order"><Button type="button" variant="outline" size="sm" onClick={onCheckOrder}>{t("checkOrder")}</Button></CommandKeyNotice>
        {moved && !working && !refusal ? <Alert variant="warning" role="alert"><AlertDescription>{t("movedInDialog")}</AlertDescription></Alert> : null}
        {refusal ? <Alert variant="destructive" role="alert"><AlertDescription>{refusal}</AlertDescription></Alert> : null}
        {changes.length > 0 ? (
          <ul className="list-disc space-y-1 ps-5 text-body">
            {changes.map((change) => <li key={change} className="wrap-anywhere">{change}</li>)}
          </ul>
        ) : null}
        {working ? <Skeleton className="h-20 w-full" /> : <div className="border-t pt-4"><MoneyRows rows={rows} money={money} /></div>}
        {working ? null : <EditWarnings warnings={warnings} />}
        {contact ? (
          <ChoiceField
            id="order-edit-tell"
            label={t("tell")}
            help={t("tellHelp", { contact })}
            control={<Checkbox id="order-edit-tell" checked={tell} disabled={saving} onCheckedChange={(checked) => onTell(checked === true)} aria-describedby="order-edit-tell-help" />}
          />
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={saving} onClick={onClose}>{t("keepEditing")}</Button>
          <Button type="button" loading={saving || working} disabled={refusal !== null && !saving} onClick={onSave}>{t("save")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

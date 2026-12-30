import { TriangleAlert } from "lucide-react";
import { useMessages } from "~/i18n";
import { orderEditMessages } from "~/i18n/order-edit";
import type { MoneyRow, Outcome } from "./edit-outcome";

/** What the edit means, in words. */
export function OutcomeWords({ outcome }: { outcome: Outcome }) {
  return (
    <div className="space-y-1">
      <p className="text-heading-md">{outcome.title}</p>
      {outcome.detail ? <p className="text-body text-muted-foreground">{outcome.detail}</p> : null}
    </div>
  );
}

/** The amounts that move, before and after, and the total. */
export function MoneyRows({ rows, money }: { rows: readonly MoneyRow[]; money: (minor: number) => string }) {
  const t = useMessages(orderEditMessages);
  return (
    <dl className="space-y-2 text-body tabular-nums">
      {rows.map((row) => {
        const amount = (minor: number) => row.minus && minor > 0 ? `−${money(minor)}` : money(minor);
        return (
          <div key={row.key} className={`flex items-baseline justify-between gap-4 ${row.strong ? "font-medium" : ""}`}>
            <dt className={row.strong ? "min-w-0" : "min-w-0 text-muted-foreground"}>{row.label}</dt>
            <dd className="text-end">
              {row.beforeMinor === row.afterMinor || row.beforeMinor === 0 ? null : <span className="block font-normal text-muted-foreground">{t("was", { amount: amount(row.beforeMinor) })}</span>}
              {amount(row.afterMinor)}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

/** What to know before saving. */
export function EditWarnings({ warnings }: { warnings: readonly string[] }) {
  const t = useMessages(orderEditMessages);
  if (warnings.length === 0) return null;
  return (
    <section aria-label={t("knowFirst")} className="space-y-2 rounded-xl border border-warning bg-warning-surface px-4 py-3 text-body">
      <p className="flex items-start gap-2 font-medium"><span className="flex h-lh items-center"><TriangleAlert className="size-4 text-warning" aria-hidden /></span>{t("knowFirst")}</p>
      {warnings.length === 1 ? <p>{warnings[0]}</p> : <ul className="list-disc space-y-1 ps-5">{warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>}
    </section>
  );
}

import { useId } from "react";
import { ChoiceField, FieldSet } from "~/components/ui/field";
import { RadioGroup, RadioGroupItem } from "~/components/ui/radio-group";
import { useMessages } from "~/i18n";
import { deliveryChangeMessages } from "~/i18n/delivery-change";

export interface DeliveryChange {
  currentMinor: number;
  offered: { methodId: string; methodName: string; amountMinor: number } | null;
}
export type DeliveryChoice = "update" | "keep";

/**
 * An order moved to an address of another delivery method: what delivery
 * costs there beside what the order charges, and which one it takes. Two
 * equal amounts ask nothing.
 */
export function DeliveryChargeChoice({ change, value, onChange, money, disabled = false }: {
  change: DeliveryChange;
  /** Null: a charge typed by hand is neither. */
  value: DeliveryChoice | null;
  onChange: (choice: DeliveryChoice) => void;
  /** Minor units of the order's currency. */
  money: (minor: number) => string;
  disabled?: boolean;
}) {
  const t = useMessages(deliveryChangeMessages);
  const id = useId();
  const { offered, currentMinor } = change;
  if (!offered) return <p role="status" className="text-body text-muted-foreground">{t("noMethod", { current: money(currentMinor) })}</p>;
  if (offered.amountMinor === currentMinor) return null;
  return (
    <FieldSet label={t("title", { method: offered.methodName, amount: money(offered.amountMinor) })}>
      <RadioGroup value={value ?? ""} onValueChange={(next) => onChange(next as DeliveryChoice)} disabled={disabled}>
        <ChoiceField id={`${id}-update`} label={t("update", { amount: money(offered.amountMinor) })} control={<RadioGroupItem id={`${id}-update`} value="update" />} />
        <ChoiceField id={`${id}-keep`} label={t("keep", { amount: money(currentMinor) })} control={<RadioGroupItem id={`${id}-keep`} value="keep" />} />
      </RadioGroup>
    </FieldSet>
  );
}

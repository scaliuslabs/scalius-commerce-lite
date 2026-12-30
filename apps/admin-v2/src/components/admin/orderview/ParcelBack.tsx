// What a parcel asks of staff, loaded when one asks (ShipmentCard).
import { useEffect, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { NumberInput } from "~/components/ui/number-input";
import { useMessages } from "~/i18n";
import { orderDetailMessages } from "~/i18n/order-detail";
import { parcelMessages } from "~/i18n/parcel";
import { silentDays } from "./parcel-asks";
import { useParcelPress, type BackLine, type CountedFor, type OrderOfParcel } from "./parcel-press";
import type { OrderShipment } from "./types";

/** The courier's `returned`: it says the parcel is back, and nobody of the shop has said so yet. */
function courierSaysBack(metadata: OrderShipment["metadata"]): boolean {
  try {
    const facts: unknown = typeof metadata === "string" ? JSON.parse(metadata) : metadata;
    return (facts as { courierSaysBack?: unknown } | null | undefined)?.courierSaysBack === true;
  } catch {
    return false;
  }
}

/** What staff typed for a line; null: nothing yet. */
type Count = { quantity: number | null; good: number | null };

/**
 * The one press that ends a parcel staff have again: its items go back on
 * sale, or to the same customer in another parcel. Shown for a parcel that
 * asks for it (`asksForStaff`). Quantities are asked only for what is not as
 * expected, and for a parcel the buyer kept in part.
 */
type ParcelBackProps = {
  order: OrderOfParcel;
  shipment: OrderShipment;
  /** Its items can be sent to this customer again. */
  again: boolean;
  /** null: your own rider, for whom staff speak. */
  courier: string | null;
  lines: ReadonlyArray<{ id: string; name: string; quantity: number }>;
  /** "Say what came back" was pressed in the header, or "It is here" on the status card: each press its own number. */
  askedFor?: number | undefined;
};

/** Drawn anew when the courier's word changes what is asked: numbers typed for one question are no answer to the other. */
export function ParcelBack(props: ParcelBackProps) {
  const countedFor = props.shipment.status === "partial_delivered" ? "kept_in_part" : "coming_back";
  return <ParcelForm key={countedFor} {...props} countedFor={countedFor} />;
}

function ParcelForm({ order, shipment, again, courier, lines, askedFor, countedFor }: ParcelBackProps & { countedFor: CountedFor }) {
  const t = useMessages(parcelMessages);
  const o = useMessages(orderDetailMessages);
  const comingBack = Boolean(shipment.returningAt);
  // A courier that brings it back has said so: the question leaves out what it did not say.
  const { pending, press, effect, before, ask, question } = useParcelPress({ order, shipmentId: shipment.id, courier: comingBack ? null : courier });
  const form = useRef<HTMLDivElement>(null);
  const partial = countedFor === "kept_in_part";
  const [counting, setCounting] = useState(partial);
  // A whole parcel is back as it left; of one the buyer kept in part nobody knows yet.
  const [typed, setTyped] = useState<Record<string, Count>>({});
  const of = (line: { id: string; quantity: number }): Count => typed[line.id] ?? (partial ? { quantity: null, good: null } : { quantity: line.quantity, good: line.quantity });
  const tooMany = (line: { id: string; quantity: number }) => (of(line).quantity ?? 0) > line.quantity ? line.quantity : (of(line).good ?? 0) > (of(line).quantity ?? 0) ? of(line).quantity : null;
  // No number is no answer: the press waits for one on every line.
  const said = (value: number | null) => value !== null && Number.isInteger(value) && value >= 0;
  const answered = lines.every((line) => said(of(line).quantity) && said(of(line).good) && tooMany(line) === null);
  // Nobody said anything of it: that is why it is asked. The menu's question then says what each button does.
  const name = courier ?? "";
  const silent = shipment.returningAt || shipment.status === "failed" || counting ? null : silentDays(shipment);
  const back: BackLine[] = lines.map((line) => ({ orderItemId: line.id, quantity: of(line).quantity ?? 0, good: of(line).good ?? 0 }));
  const count = counting ? { lines: back, countedFor } : undefined;
  // To the first number it asks for, else to its question, also when the press was there before this form.
  useEffect(() => {
    if (askedFor === undefined) return;
    const number = form.current?.querySelector("input");
    form.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    if (number) number.focus({ preventScroll: true });
    else ask("back", back);
    // Only a new press should ask.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [askedFor]);
  const say = (way: "back" | "again") => comingBack || partial ? press(way, count) : ask(way, back, count);
  // Nobody said that it was picked up before it turned back: booked by mistake is as likely as refused.
  const neverLeft = !shipment.pickedUpAt || (shipment.returningAt != null && shipment.pickedUpAt >= shipment.returningAt);

  return (
    <div ref={form} className="space-y-2" data-testid="parcel-back">
      <p className="text-muted-foreground">
        {silent !== null ? t("parcelBack.silent", { courier: name, count: silent })
          : partial ? t("parcelBack.part") : courierSaysBack(shipment.metadata) ? t("parcelBack.says", { courier: name }) : t(counting ? "parcelBack.wrongHelp" : "parcelBack.help")}
        {silent === null && answered ? ` ${effect(back)}` : null}
        {again && !counting && silent === null ? ` ${t("parcelBack.againHelp")}` : null}
      </p>
      {before(back) ? <p>{before(back)}</p> : null}
      {counting ? (
        <ul className="space-y-2">
          {lines.map((line) => {
            const limit = tooMany(line);
            return (
              <li key={line.id} className="space-y-1">
                <p className="break-words">{line.name}</p>
                <div className="flex flex-wrap gap-3">
                  {partial ? (
                    <label className="space-y-1">
                      <span className="text-muted-foreground">{t("parcelBack.quantity")}</span>
                      <NumberInput
                        integer
                        aria-label={t("parcelBack.quantityOf", { name: line.name, count: line.quantity })}
                        aria-invalid={limit !== null || undefined}
                        value={of(line).quantity}
                        disabled={pending}
                        onValueChange={(value) => setTyped((all) => ({ ...all, [line.id]: { quantity: value, good: value } }))}
                      />
                    </label>
                  ) : null}
                  <label className="space-y-1">
                    <span className="text-muted-foreground">{t("parcelBack.good")}</span>
                    <NumberInput
                      integer
                      aria-label={t("parcelBack.goodOf", { name: line.name, count: said(of(line).quantity) ? of(line).quantity! : line.quantity })}
                      aria-invalid={limit !== null || undefined}
                      value={of(line).good}
                      disabled={pending}
                      onValueChange={(value) => setTyped((all) => ({ ...all, [line.id]: { ...of(line), good: value } }))}
                    />
                  </label>
                </div>
                {limit !== null ? <p role="alert" className="text-destructive">{t("parcelBack.tooMany", { count: limit })}</p> : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button" size="sm" variant={partial || (comingBack && !(again && neverLeft)) ? "default" : "outline"} loading={pending}
          disabled={counting && !answered}
          onClick={() => say("back")}
        >
          {o("parcelBack")}
        </Button>
        {partial ? (
          <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => ask("nothing", [], { lines: back.map((line) => ({ ...line, quantity: 0, good: 0 })), countedFor })}>{t("parcelBack.nothing")}</Button>
        ) : null}
        {again && !counting ? (
          <Button type="button" size="sm" variant={neverLeft || comingBack ? "outline" : "ghost"} disabled={pending} onClick={() => say("again")}>{t("parcelBack.again")}</Button>
        ) : null}
        {!counting && lines.length > 0 ? (
          <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => setCounting(true)}>{t("parcelBack.wrong")}</Button>
        ) : null}
      </div>
      {question}
    </div>
  );
}

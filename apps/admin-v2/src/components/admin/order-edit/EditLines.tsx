import { useId, type ReactNode } from "react";
import { Minus, Package, Plus, Trash2, Undo2 } from "lucide-react";
import { LINE_BUNDLE_PROPERTY_KEY } from "@scalius/shared/line-properties";
import { mediaImageUrl } from "@scalius/shared/media-variants";
import { MAX_LINE_QUANTITY } from "@scalius/shared/order-limits";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { OrderItemQuantityInput } from "~/components/admin/order-form/OrderItemQuantityInput";
import { formatNumber, useMessages } from "~/i18n";
import { orderEditMessages } from "~/i18n/order-edit";
import { useLineEntryText } from "~/lib/line-entry-text";
import { besideRow, itemName, ofAdded, ofRow, rowTotal, unitsOf, type EditDraft, type EditQuote, type EditRow } from "./edit-draft";

export const rowQuantityId = (key: string) => `order-edit-${key}`;

/** The order's items, each with its number, what it comes to and the way out and back; the new ones first, under the search. */
export function EditLines({ rows, draft, quote, current, money, unitPrice, refusedRows, refusedAdded, onUnits, onAdded, onRemoveAdded }: {
  rows: readonly EditRow[];
  draft: EditDraft;
  /** The last answer. `current`: it is of what the page shows now. */
  quote: EditQuote;
  current: boolean;
  money: (minor: number) => string;
  /** A new item's price before the first answer (major units). */
  unitPrice: (price: number) => string;
  refusedRows: Readonly<Record<string, string>>;
  refusedAdded: Readonly<Record<number, string>>;
  onUnits: (row: EditRow, units: number) => void;
  onAdded: (key: string, quantity: number) => void;
  onRemoveAdded: (key: string) => void;
}) {
  const t = useMessages(orderEditMessages);
  const present = useLineEntryText();
  return (
    <ul className="divide-y border-t">
      {draft.added.map((item, index) => {
        const priced = current ? rowTotal(quote, ofAdded(index)).afterMinor : 0;
        const name = itemName({ title: item.name ?? "", variantLabel: item.variantLabel || null });
        return (
          <Row
            key={item.key}
            image={item.image}
            title={item.name ?? ""}
            badge={<Badge variant="info">{t("newItem")}</Badge>}
            lines={[item.variantLabel, unitPrice(item.price), ...(item.propertiesDisplay ?? []).map(present).map((property) => `${property.label}: ${property.displayValue}`)]}
            error={refusedAdded[index]}
            quantity={(describedBy) => (
              <Stepper id={rowQuantityId(item.key)} name={name} units={item.quantity} least={1} onUnits={(quantity) => onAdded(item.key, quantity)} describedBy={describedBy} />
            )}
            total={priced > 0 ? money(priced) : unitPrice(item.price * item.quantity)}
            action={<RemoveButton label={t("takeOutName", { name })} onClick={() => onRemoveAdded(item.key)} />}
          />
        );
      })}
      {rows.map((row) => {
        const units = unitsOf(row, draft);
        const name = itemName(row);
        const { beforeMinor, afterMinor } = rowTotal(quote, ofRow(row));
        const beside = current ? quote.lines.filter(besideRow(row)) : [];
        const free = row.unitPriceMinor > 0 && quote.lines.some((line) => ofRow(row)(line) && line.quantity.before > 0 && line.total.beforeMinor === 0);
        // Until the answer is there, the price it was sold at says it.
        const now = current ? afterMinor : row.unitPriceMinor * units;
        const facts = row.reasons.map(({ reason, count }) => t(`stays.${reason}`, { count }));
        if (units === 0) {
          return (
            <Row
              key={row.key}
              image={row.item?.productImage ?? null}
              title={row.title}
              out
              lines={[row.variantLabel, t("takenOut")]}
              error={refusedRows[row.key]}
              action={(
                <Button type="button" variant="outline" size="sm" onClick={() => onUnits(row, row.units)} aria-label={t("putBackName", { name })}>
                  <Undo2 className="size-4" aria-hidden />
                  {t("putBack")}
                </Button>
              )}
            />
          );
        }
        return (
          <Row
            key={row.key}
            image={row.item?.productImage ?? null}
            title={row.title}
            lines={[
              row.variantLabel,
              ...(row.isKit ? kitContents(row) : []),
              ...(row.item?.properties ?? []).filter((property) => property.key !== LINE_BUNDLE_PROPERTY_KEY).map(present).map((property) => `${property.label}: ${property.displayValue}`),
              [free ? null : money(row.unitPriceMinor), units === row.units ? null : t("was", { amount: formatNumber(row.units) })].filter(Boolean).join(" · "),
              facts.join(" · "),
              beside.length > 0 ? t("moreAtPrice", { count: units - row.units, price: money(row.unitPriceMinor) }) : null,
            ]}
            error={refusedRows[row.key]}
            quantity={(describedBy) => (
              <Stepper
                id={rowQuantityId(row.key)}
                name={name}
                units={units}
                least={row.least}
                leastMessage={row.least > 0 ? t("keepsAtLeast", { count: row.least }) : undefined}
                onUnits={(next) => onUnits(row, next)}
                describedBy={describedBy}
              />
            )}
            total={free && afterMinor === beforeMinor ? <><s className="font-normal text-muted-foreground">{money(now)}</s> {money(0)}</> : money(now)}
            before={units === row.units ? null : t("was", { amount: money(beforeMinor) })}
            action={row.least > 0 ? <span className="w-11 shrink-0 max-sm:hidden sm:pointer-fine:w-9" aria-hidden /> : <RemoveButton label={t("takeOutName", { name })} onClick={() => onUnits(row, 0)} />}
          />
        );
      })}
    </ul>
  );
}

/** A bundle's items as one bundle holds them; an item sold at two prices is one. */
function kitContents(row: EditRow): string[] {
  const items = new Map<string, { name: string; perUnit: number }>();
  for (const member of row.members) {
    const key = member.variantId ?? member.orderItemId;
    items.set(key, { name: itemName(member), perUnit: (items.get(key)?.perUnit ?? 0) + member.perUnit });
  }
  return [...items.values()].map(({ name, perUnit }) => `${formatNumber(perUnit)} × ${name}`);
}

function RemoveButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Button type="button" variant="ghost" size="icon" className="shrink-0" onClick={onClick} aria-label={label} title={label}>
      <Trash2 className="size-4" />
    </Button>
  );
}

function Row({ image, title, badge, lines, error, quantity, total, before, action, out = false }: {
  image: string | null;
  title: string;
  badge?: ReactNode;
  lines: ReadonlyArray<string | null | undefined>;
  error?: string | undefined;
  quantity?: (describedBy: string | undefined) => ReactNode;
  total?: ReactNode;
  before?: string | null;
  action: ReactNode;
  out?: boolean;
}) {
  const noteId = useId();
  const shown = lines.filter(Boolean);
  return (
    <li className="flex flex-wrap items-start gap-x-3 gap-y-2 py-3 text-body">
      <div className="flex size-12 shrink-0 items-center justify-center overflow-hidden rounded-md border bg-muted">
        {image ? <img src={mediaImageUrl(image, 128)} alt="" className={`size-full object-contain ${out ? "opacity-50" : ""}`} loading="lazy" decoding="async" />
          : <Package className="size-5 text-muted-foreground" aria-hidden />}
      </div>
      <div className="min-w-0 flex-1 basis-28">
        <p className="flex flex-wrap items-center gap-2">
          <span className={out ? "min-w-0 text-muted-foreground line-through wrap-anywhere" : "min-w-0 font-medium wrap-anywhere"}>{title}</span>
          {badge}
        </p>
        {shown.map((line, index) => <p key={index} className="text-muted-foreground tabular-nums wrap-anywhere">{line}</p>)}
        {error ? <p id={noteId} role="alert" className="text-destructive">{error}</p> : null}
      </div>
      {/* On a phone the number and what it comes to are a line of their own; the way out stays beside the name. */}
      {quantity ? (
        <div className="flex items-start gap-2 max-sm:order-last max-sm:w-full">
          {quantity(error ? noteId : undefined)}
          <div className="ms-auto min-w-32 pt-2 text-end tabular-nums">
            <p className="font-medium">{total}</p>
            {before ? <p className="text-muted-foreground">{before}</p> : null}
          </div>
        </div>
      ) : null}
      {action}
    </li>
  );
}

function Stepper({ id, name, units, least, leastMessage, onUnits, describedBy }: {
  id: string;
  name: string;
  units: number;
  /** The fewest it may have; a line that may go keeps one here and has its own way out. */
  least: number;
  leastMessage?: string;
  onUnits: (units: number) => void;
  describedBy?: string | undefined;
}) {
  const t = useMessages(orderEditMessages);
  const floor = Math.max(1, least);
  return (
    <div className="flex items-start gap-1">
      <Button type="button" variant="outline" size="icon" className="shrink-0" disabled={units <= floor} onClick={() => onUnits(units - 1)} aria-label={t("less", { name })}>
        <Minus className="size-4" />
      </Button>
      <OrderItemQuantityInput
        id={id}
        quantity={units}
        itemName={name}
        onQuantityChange={onUnits}
        minQuantity={least}
        belowMinimumMessage={leastMessage}
        describedBy={describedBy}
        className="w-16 text-center"
      />
      <Button type="button" variant="outline" size="icon" className="shrink-0" disabled={units >= MAX_LINE_QUANTITY} onClick={() => onUnits(units + 1)} aria-label={t("more", { name })}>
        <Plus className="size-4" />
      </Button>
    </div>
  );
}

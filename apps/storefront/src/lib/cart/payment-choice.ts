/**
 * How the buyer means to pay, chosen on the cart page (components/cart/CartPaymentMethods.astro). The rows are the
 * store's; the buyer's quote says which can pay this order. One that can't keeps its place, is off and says so, so the
 * page never moves under a finger; the choice then goes to the first that can, and back to the buyer's own the moment
 * it can be had again. Only a press changes what is the buyer's own.
 */
import { readCheckoutPaymentSelection, writeCheckoutPaymentSelection } from "@/lib/checkout/session-state";

export interface CartPaymentChoice {
  /** The method chosen; null in a store that shows none. */
  chosen(): string | null;
  /** The provider's page the chosen method goes on to, by its name; null for one that is paid here. */
  goesTo(): string | null;
  /** The methods the latest quote allows, in its order (null: not known yet). True when that changed the choice. */
  offer(methods: readonly string[] | null): boolean;
}

export function cartPaymentChoice(root: ParentNode, onChoice: (method: string) => void, signal?: AbortSignal): CartPaymentChoice {
  const list = root.querySelector<HTMLElement>("[data-cart-payment-methods]");
  const nothing = root.querySelector<HTMLElement>("[data-cart-nothing-to-pay]");
  const rows = [...(list?.querySelectorAll<HTMLElement>("[data-cart-pays]") ?? [])].map((row) => ({
    row, id: row.dataset.cartPays!, input: row.querySelector<HTMLInputElement>('input[type="radio"]')!,
  }));
  const chosenRow = () => rows.find(({ input }) => input.checked && !input.disabled) ?? null;
  // The buyer's own choice, on this visit, before the merchant's first.
  const kept = rows.find(({ id, row }) => id === readCheckoutPaymentSelection() && row.dataset.asksFirst === undefined);
  if (kept) kept.input.checked = true;
  // The buyer's own: what was pressed, on an earlier visit too; until then the way the page opened with.
  const stored = readCheckoutPaymentSelection();
  let own = rows.some(({ id }) => id === stored) ? stored : chosenRow()?.id ?? null;
  list?.addEventListener("change", (event) => {
    const method = (event.target as HTMLInputElement | null)?.value;
    if (!method) return;
    own = method;
    writeCheckoutPaymentSelection(method);
    onChoice(method);
  }, { signal });
  return {
    chosen: () => chosenRow()?.id ?? null,
    goesTo: () => {
      const row = chosenRow()?.row;
      return row?.dataset.hosted === undefined ? null : row.dataset.label ?? null;
    },
    offer(methods) {
      const before = chosenRow()?.id ?? null;
      const free = methods?.includes("none") === true;
      if (list) list.hidden = free;
      if (nothing) nothing.hidden = !free;
      if (free) return false;
      const order = methods ?? [];
      for (const { row, id, input } of rows) {
        const offered = methods === null ? row.dataset.asksFirst === undefined : methods.includes(id);
        row.toggleAttribute("data-offered", offered);
        input.disabled = !offered;
        const how = row.querySelector<HTMLElement>("[data-pays-how]");
        if (how) how.hidden = !offered;
        row.querySelector<HTMLElement>("[data-pays-not]")!.hidden = offered;
      }
      // A store app may order them for this cart: the quote's order stands, the others after.
      const place = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
      const sorted = methods ? [...rows].sort((a, b) => place(a.id) - place(b.id)) : rows;
      if (methods && sorted.filter(({ id }) => order.includes(id)).some((entry, index) => rows.filter(({ id }) => order.includes(id))[index] !== entry)) {
        list?.append(...sorted.map(({ row }) => row));
      }
      const next = sorted.find(({ id, input }) => id === own && !input.disabled) ?? chosenRow() ?? sorted.find(({ input }) => !input.disabled);
      if (next) next.input.checked = true;
      own ??= next?.id ?? null;
      return (chosenRow()?.id ?? null) !== before;
    },
  };
}

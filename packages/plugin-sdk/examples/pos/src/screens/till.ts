// The till (`admin.screens`): a full screen of the dashboard for ringing up
// sales. It reaches only this app's admin routes, as the cashier signed in.
//
// - What it looked up stays on the device (`screen.storage`), so a known item
//   scans without a connection.
// - A sale goes into the queue (`screen.queue`) under its own id and is
//   written to the device before the receipt prints. Without a connection it
//   is sent when the line is back, once.
// - The store checks the total. A sale it refuses (a price moved while the
//   line was down) stays on the till for the cashier to look at.

import { defineScreen, type ScreenApi } from "@scalius/plugin-sdk/screen";
import type { SaleInput, TillItem } from "../index";

type Line = { item: TillItem; quantity: number };
type Catalog = Record<string, TillItem>;

const text = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const amount = (minor: number) => (minor / 100).toFixed(2);
const total = (lines: readonly Line[]) => lines.reduce((sum, line) => sum + line.item.priceMinor * line.quantity, 0);

function receipt(saleId: string, lines: readonly Line[]): string {
  const rows = lines.map((line) => `<tr><td>${line.quantity} × ${text(line.item.title)}</td><td>${amount(line.item.priceMinor * line.quantity)}</td></tr>`).join("");
  return `<title>Receipt</title><style>body{font:12px monospace;width:72mm}td:last-child{text-align:right}table{width:100%}</style>
    <table>${rows}<tr><td>Total</td><td>${amount(total(lines))}</td></tr></table><p>${text(saleId)}</p>`;
}

export default defineScreen(async (screen: ScreenApi) => {
  const { root } = screen;
  root.innerHTML = `
    <form><label>Scan or type a code <input name="code" autocomplete="off"></label> <button type="button" name="camera">Camera</button></form>
    <p role="status"></p>
    <ul></ul>
    <label>Buyer's phone <input name="phone" type="tel"></label>
    <button type="button" name="cash" disabled></button>`;
  const find = <T extends Element>(selector: string) => root.querySelector(selector) as T;
  const code = find<HTMLInputElement>("[name=code]");
  const phone = find<HTMLInputElement>("[name=phone]");
  const cash = find<HTMLButtonElement>("[name=cash]");
  const say = (words: string) => { find("[role=status]").textContent = words; };

  let lines: Line[] = [];
  const catalog = await screen.storage.get<Catalog>("catalog") ?? {};
  let counter = await screen.storage.get<string>("counter");

  const draw = () => {
    find("ul").replaceChildren(...lines.map((line) => {
      const row = document.createElement("li");
      row.textContent = `${line.quantity} × ${line.item.title}: ${amount(line.item.priceMinor * line.quantity)}`;
      return row;
    }));
    cash.textContent = `Cash ${amount(total(lines))}`;
    cash.disabled = lines.length === 0 || !counter;
  };

  async function add(scanned: string): Promise<void> {
    let item = catalog[scanned];
    try {
      const answer = await screen.call<{ item: TillItem | null }>("item", { query: { code: scanned } });
      item = answer.body.item ?? undefined;
      if (item) await screen.storage.set("catalog", Object.assign(catalog, { [scanned]: item }));
    } catch {
      // No connection: the item as it was last seen.
    }
    if (!item) return say(`Nothing has the code ${scanned}.`);
    const line = lines.find((entry) => entry.item.variantId === item.variantId);
    if (line) line.quantity += 1;
    else lines.push({ item, quantity: 1 });
    say("");
    draw();
  }

  async function sell(): Promise<void> {
    if (!phone.value.trim()) return say("Type the buyer's phone number.");
    const sold = lines;
    const saleId = crypto.randomUUID();
    const sale: SaleInput = {
      saleId,
      locationId: counter!,
      buyer: { name: "Walk-in", phone: phone.value.trim() },
      items: sold.map(({ item, quantity }) => ({ productId: item.productId, variantId: item.variantId, quantity })),
      tenders: [{ via: "cash", amountMinor: total(sold) }],
      expectedTotalMinor: total(sold),
    };
    // Kept on the device first: only then is it a sale.
    await screen.queue.add("sell", { id: saleId, body: sale });
    lines = [];
    phone.value = "";
    draw();
    await screen.print(receipt(saleId, sold));
  }

  find("form").addEventListener("submit", (event) => {
    event.preventDefault();
    const scanned = code.value.trim();
    code.value = "";
    if (scanned) void add(scanned);
  });
  find("[name=camera]").addEventListener("click", () => {
    void screen.scan().then((result) => (result ? add(result.code) : undefined));
  });
  cash.addEventListener("click", () => void sell());
  screen.on("answered", ({ id, answer }) => {
    if (!answer.ok) say(`The store refused sale ${id}: ${(answer.body as { error?: string }).error ?? answer.status}.`);
  });

  draw();
  if (!counter) {
    const { body } = await screen.call<{ counters: Array<{ id: string }> }>("counters");
    counter = body.counters[0]?.id ?? null;
    if (counter) await screen.storage.set("counter", counter);
    else say("This till has no counter: link a shop to its sales channel.");
    draw();
  }
  code.focus();
});

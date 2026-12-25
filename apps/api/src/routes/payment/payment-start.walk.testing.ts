// Test-only: random steps of a buyer, the staff and two payment providers on
// one cash order at a time, with a rival step landing inside another's write.
// The providers here keep their own books, as real ones do: a page takes money
// until it is closed there, whatever the store thinks of it.
import { processCodAction } from "@scalius/core/modules/fulfilment";
import type { Database } from "@scalius/database/client";
import { expect } from "vitest";
import type { Rng } from "../../testing/cache-dvc/rng";
import { type createPayStore, METHOD_A, METHOD_B } from "./payment-start.testing";

interface Page { method: string; orderId: string; amountMinor: number; open: boolean; taken: number; refunded: number }
type Rows = <T>(query: string) => Promise<T[]>;
interface OrderNow { version: number; status: string; payment: string; total: number; paid: number; due: number; item: string; units: number }

export function createPaymentWalk(input: { store: Awaited<ReturnType<typeof createPayStore>>; db: Database; rows: Rows; drain: () => Promise<unknown>; rng: Rng }) {
  const { store, db, rows, drain, rng } = input;
  const pages = new Map<string, Page>();
  /** What a provider still has to tell the store. */
  const mail: { ref: string; kind: "confirmed" | "failed" }[] = [];
  const cash = new Map<string, number>();
  const log: string[] = [];

  for (const [method, { gateway }] of Object.entries(store.gateways)) {
    const create = gateway.createSession;
    gateway.createSession = async (session, call) => {
      const made = await create(session, call);
      const ref = made.providerRef!;
      if (!pages.has(ref)) pages.set(ref, { method, orderId: session.orderId, amountMinor: session.amountMinor, open: true, taken: 0, refunded: 0 });
      return made;
    };
    gateway.cancelSession = async ({ providerRef }) => {
      const page = pages.get(providerRef)!;
      if (page.taken > 0) return { status: "paid" };
      page.open = false;
      return { status: "cancelled" };
    };
    const refund = gateway.refund!;
    const refunds = new Set<string>();
    gateway.refund = async (request, call) => {
      const page = pages.get(request.secondaryRef!.replace("txn_", ""))!;
      if (!refunds.has(request.idempotencyKey)) page.refunded += request.amountMinor;
      refunds.add(request.idempotencyKey);
      return refund(request, call);
    };
  }

  const read = async (id: string): Promise<OrderNow> => {
    const [order] = await rows<OrderNow>(`SELECT o.version, o.status, o.payment_status AS payment, o.total_amount_minor AS total, o.paid_amount_minor AS paid,
      o.balance_due_minor AS due, i.id AS item, i.quantity AS units FROM orders o JOIN order_items i ON i.order_id = o.id WHERE o.id = '${id}'`);
    return Object.fromEntries(Object.entries(order!).map(([key, value]) => [key, typeof value === "bigint" || (key !== "item" && /^\d+$/.test(String(value))) ? Number(value) : value])) as unknown as OrderNow;
  };
  /** A refusal is an answer; anything else is a fault. */
  const refusable = async (work: () => Promise<unknown>) => {
    try {
      await work();
      return "done";
    } catch (error) {
      const { status, message } = error as { status?: number; message: string };
      if (status === undefined || status >= 500) throw error;
      return `refused: ${message}`;
    }
  };

  /** Staff changed what the order asks for: now and then the drain runs before anything else, and no page may still ask for the old amount. */
  const changed = async (id: string, answer: string) => {
    if (answer !== "done" || rng.chance(0.5)) return answer;
    await drain();
    const { status, due } = await read(id);
    for (const [ref, page] of pages) {
      if (page.orderId === id && page.open) expect([ref, status === "cancelled" ? 0 : due], log.join("\n")).toEqual([ref, page.amountMinor]);
    }
    return "done, drained";
  };

  const steps: Record<string, (order: { id: string; proof: string }) => Promise<string>> = {
    async press(order) {
      const now = await read(order.id);
      const method = rng.chance(0.5) ? METHOD_A : METHOD_B;
      // Now and then the page was opened before the last change of the order.
      const shown = rng.chance(0.2) ? 56_000 : now.due;
      const answer = await store.pay(order, method, Math.max(shown, 1) / 100);
      if (answer.status >= 500) throw new Error(`press answered ${answer.status}: ${JSON.stringify(answer.error)}`);
      if (answer.data.sessionKey) expect(pages.get(answer.data.sessionKey)!.amountMinor, "charged what the button said").toBe(shown);
      return `${method} for ${shown}: ${answer.status} ${answer.error?.code ?? answer.data.sessionKey ?? answer.data.status}`;
    },
    async payAtProvider(order) {
      const open = [...pages].filter(([, page]) => page.orderId === order.id && page.open);
      if (open.length === 0) return "no open page";
      const [ref, page] = open[rng.int(0, open.length - 1)]!;
      if (rng.chance(0.2)) {
        mail.push({ ref, kind: "failed" });
        return `${ref} declined`;
      }
      Object.assign(page, { open: false, taken: page.amountMinor });
      mail.push({ ref, kind: "confirmed" });
      return `${ref} took ${page.amountMinor}`;
    },
    async webhook() {
      if (mail.length === 0) return "no message";
      const index = rng.int(0, mail.length - 1);
      const [message] = rng.chance(0.3) ? [mail[index]!] : mail.splice(index, 1);
      return `${message!.kind} ${message!.ref}: ${await deliver(message!)}`;
    },
    async edit(order) {
      const now = await read(order.id);
      const units = now.units === 3 ? 1 : now.units + 1;
      return `to ${units}: ${await changed(order.id, await refusable(() => store.edit(order.id, now.version, now.item, units)))}`;
    },
    cancel: async (order) => changed(order.id, await refusable(() => store.cancel(order.id))),
    send: (order) => refusable(() => store.send(order.id)),
    async cash(order) {
      const { due } = await read(order.id);
      const answer = await refusable(() => processCodAction(db, order.id, { action: "collected", collectedBy: "Rider", collectedAmountMinor: due }));
      if (answer === "done") cash.set(order.id, (cash.get(order.id) ?? 0) + due);
      return `${due}: ${await changed(order.id, answer)}`;
    },
    async drain() {
      await drain();
      return "";
    },
  };
  const WEIGHTS: Record<string, number> = { press: 6, payAtProvider: 4, webhook: 4, edit: 3, cancel: 1, send: 2, cash: 2, drain: 2 };
  const DECK = Object.entries(WEIGHTS).flatMap(([name, weight]) => Array.from({ length: weight }, () => name));

  async function deliver({ ref, kind }: { ref: string; kind: "confirmed" | "failed" }): Promise<number> {
    const page = pages.get(ref)!;
    const { status } = await store.say(page.method, ref, page.orderId, kind === "confirmed" ? { kind, amountMinor: page.taken } : { kind });
    if (status >= 500) throw new Error(`webhook answered ${status}`);
    return status;
  }
  const run = async (name: string, order: { id: string; proof: string }) => {
    log.push(`${name} ${await steps[name]!(order)}`);
  };
  const pick = () => DECK[rng.int(0, DECK.length - 1)]!;

  return {
    log,
    step: (order: { id: string; proof: string }) => run(pick(), order),
    run,
    /** `rival` lands between the reads of the next step and its first write. */
    async raced(order: { id: string; proof: string }) {
      const batch = db.batch;
      let landed = false;
      db.batch = (async (statements: never) => {
        if (!landed) {
          landed = true;
          db.batch = batch;
          log.push("  meanwhile:");
          await run(pick(), order);
        }
        return batch.call(db, statements);
      }) as unknown as typeof db.batch;
      try {
        await run(pick(), order);
      } finally {
        db.batch = batch;
      }
    },
    /** Every message arrives and the drain runs until it is quiet; then the books must agree. */
    async settle(order: { id: string }) {
      for (let round = 0; round < 6; round += 1) {
        for (const message of mail.splice(0)) await deliver(message);
        await drain();
      }
      const now = await read(order.id);
      const mine = [...pages].filter(([, page]) => page.orderId === order.id);
      const held = mine.reduce((sum, [, page]) => sum + page.taken - page.refunded, 0);
      const story = log.join("\n");
      expect(now.paid, `the order records the money taken\n${story}`).toBe(held + (cash.get(order.id) ?? 0));
      const open = mine.filter(([, page]) => page.open);
      expect(open.length, `one open page at most\n${story}`).toBeLessThanOrEqual(1);
      if (now.status === "cancelled") expect(held, `nothing is kept for a cancelled order\n${story}`).toBe(0);
      if (now.status === "cancelled" || now.due === 0) expect(open.map(([ref]) => ref), `nothing can be paid on a closed or paid order\n${story}`).toEqual([]);
      for (const [ref, page] of open) expect(page.amountMinor, `${ref} asks for what the order owes\n${story}`).toBe(now.due);
    },
  };
}

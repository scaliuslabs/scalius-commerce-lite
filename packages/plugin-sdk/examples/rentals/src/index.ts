// Rentals (`acme.rentals`): the buyer rents by date, pays a deposit now and the
// rest later, and the dates can still move afterwards.
//
// - Two line inputs, `from` and `to`. `cart.line_prices` charges the day price
//   times the days; `cart.validate` refuses dates that are taken and books
//   them with the order (`commit`), so two buyers never get the same days.
// - `checkout.deposit` asks for the share the product's own custom field names.
//   The rest is owed on the order: its pay link, a kept card or money received.
// - The job `move_booking` changes the dates on a placed order (start it from
//   your page or route). The calendar and the order are two writes, so their
//   order matters: hold the new days first, then change the order, then let the
//   old days go. Stopped anywhere, both are held and the job's next try
//   finishes; a refusal gives the new days back. A hold names its line, so days
//   someone else booked are never taken for its own.
import { defineManifest, definePlugin, PLUGIN_API_VERSION, platformErrorCode, readMany, type PluginContext } from "@scalius/plugin-sdk";

export const manifest = defineManifest({
  id: "acme.rentals",
  name: "Rentals",
  version: "0.1.0",
  apiVersion: PLUGIN_API_VERSION,
  description: "Rent products by date, with a deposit now and the rest later.",
  author: { name: "Acme" },
  scopes: ["read_orders", "write_orders", "read_products"],
  objects: { calendars: { name: "Calendars", fields: [{ key: "booked", name: "Booked days", type: "json" }] } },
  customFields: [{ ownerType: "product", key: "deposit_percent", name: "Deposit (%)", type: "integer" }],
  checkout: {
    lineInputs: [
      { key: "from", label: "From", type: "text", maxLength: 10 },
      { key: "to", label: "To", type: "text", maxLength: 10 },
    ],
  },
  jobs: [{ name: "move_booking", title: "Move a booking" }],
  functions: [
    { point: "cart.line_prices", onError: "block" },
    { point: "cart.validate", onError: "block", reads: [{ as: "calendar", object: "calendars", key: "line.variantId", max: 50 }] },
    { point: "checkout.deposit", onError: "block", reads: [{ as: "terms", customFields: ["product:deposit_percent"], max: 50 }] },
  ],
});

/** The days a thing is out: from the first, up to but not including the second. */
export type Stay = [from: string, to: string];
interface Line { lineId: string; productId: string; variantId: string; properties: Record<string, string> }

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const daysOf = ([from, to]: Stay) => Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);
const same = (a: Stay, b: Stay) => a[0] === b[0] && a[1] === b[1];
const meet = (a: Stay, b: Stay) => a[0] < b[1] && b[0] < a[1];

/** The days a line rents; null for a line that rents nothing, or whose days make no stay. */
function stayOf(line: Pick<Line, "properties">): Stay | null {
  const stay: Stay = [line.properties["acme.rentals.from"] ?? "", line.properties["acme.rentals.to"] ?? ""];
  return stay.every((day) => DAY.test(day)) && daysOf(stay) > 0 ? stay : null;
}

/** Booked days in a calendar, and the order line that moved here (or, with `moving:`, is about to). */
type Booking = [from: string, to: string, holder?: string];
const heldFor = (booking: Booking, stay: Stay, holder: string) => same([booking[0], booking[1]], stay) && booking[2] === holder;

/** `from`: the days the order's line says now. */
export interface MoveBooking { orderId: string; lineId: string; variantId: string; from: Stay; to: Stay }

/** Move a booking: `moved`, or why not. Safe to run again after any interruption. */
async function moveBooking(ctx: PluginContext, { orderId, lineId, variantId, from, to }: MoveBooking): Promise<"moved" | "taken" | "refused"> {
  if (same(from, to)) return "moved";
  const calendars = ctx.objects.calendars!;
  const moving = `moving:${lineId}`;
  /** Rewrites the booked days at the revision they were read, again when another booking came between; null leaves them. */
  const rewrite = async (change: (booked: Booking[]) => Booking[] | null): Promise<void> => {
    for (let tries = 1; ; tries += 1) {
      const version = await calendars.getVersion(variantId);
      const next = change((version?.data.booked as Booking[] | undefined) ?? []);
      if (!next) return;
      try {
        await calendars.put(variantId, { booked: next }, { expectedRevision: version?.revision ?? null });
        return;
      } catch (error) {
        if (platformErrorCode(error) !== "object_conflict" || tries >= 5) throw error;
      }
    }
  };
  // 1. The new days are held beside the old ones.
  let state = "held" as "held" | "moved" | "taken";
  await rewrite((booked) => {
    state = booked.some((booking) => heldFor(booking, to, lineId)) ? "moved"
      : booked.some((booking) => !same([booking[0], booking[1]], from) && !heldFor(booking, to, moving) && meet([booking[0], booking[1]], to)) ? "taken" : "held";
    return state === "held" && !booked.some((booking) => heldFor(booking, to, moving)) ? [...booked, [...to, moving]] : null;
  });
  if (state !== "held") return state;
  // 2. The order says them. The same answers again change nothing, so a repeat is safe.
  const read = await ctx.api.call<{ order: { revision: number } }>("orders.get", { path: { id: orderId } });
  if (!read.ok || !read.data) throw new Error(`The order could not be read (${read.error?.code ?? read.status}).`);
  const changed = await ctx.api.call("orders.update_line_inputs", {
    path: { id: orderId, lineId },
    body: { expectedRevision: read.data.order.revision, inputs: { from: to[0], to: to[1] } },
  });
  // No clear answer, or the order moved meanwhile: both stay held, and the next try asks again.
  if (!changed.ok && (changed.status >= 500 || changed.status === 429 || changed.error?.code === "order_revision_conflict")) {
    throw new Error(`The order did not take the days yet (${changed.error?.code ?? changed.status}).`);
  }
  // 3. The days nobody rents any more are free.
  await rewrite((booked) => changed.ok
    ? booked.flatMap((booking): Booking[] => same([booking[0], booking[1]], from) ? [] : [heldFor(booking, to, moving) ? [...to, lineId] : booking])
    : booked.filter((booking) => !heldFor(booking, to, moving)));
  return changed.ok ? "moved" : "refused";
}

export default definePlugin({
  manifest,
  jobs: {
    move_booking: async (ctx, { input }) => ({ done: true, message: await moveBooking(ctx, input as unknown as MoveBooking) }),
  },
  functions: {
    "cart.line_prices": ({ cart }) => ({
      prices: cart.lines.flatMap((line) => {
        const stay = stayOf(line);
        return stay ? [{ lineId: line.lineId, unitPriceMinor: line.unitPriceMinor * daysOf(stay) }] : [];
      }),
    }),
    "cart.validate": ({ cart, reads }) => {
      const calendar = readMany<{ booked: Stay[] }>(reads, "calendar");
      const next = new Map<string, Stay[]>();
      for (const line of cart.lines) {
        if (!line.properties["acme.rentals.from"] && !line.properties["acme.rentals.to"]) continue;
        const stay = stayOf(line);
        if (!stay) return { errors: [{ code: "dates", message: "Choose the first and the last day.", lineId: line.lineId }] };
        const booked = next.get(line.variantId) ?? calendar[line.variantId]?.data.booked ?? [];
        if (booked.some((other) => meet(other, stay))) return { errors: [{ code: "dates_taken", message: "Those dates are taken.", lineId: line.lineId }] };
        next.set(line.variantId, [...booked, stay]);
      }
      return { errors: [], commit: [...next].map(([key, booked]) => ({ as: "calendar", key, record: { booked } })) };
    },
    "checkout.deposit": ({ cart, reads }) => {
      const terms = readMany<{ deposit_percent?: number }>(reads, "terms");
      const percent = Math.max(0, ...cart.lines.map((line) => (stayOf(line) ? Number(terms[line.productId]?.data.deposit_percent ?? 0) : 0)));
      return { deposit: percent > 0 ? { percent } : null };
    },
  },
});

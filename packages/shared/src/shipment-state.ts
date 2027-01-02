// A shipment's states and their machine, declared once. Each state has its
// tone on a badge and whether the parcel is settled (the courier's part is
// over). Couriers report states in any order, so the machine is an open and
// settled rule rather than an edge table:
//
// - The courier's report (its answer to a booking, a tracking answer, a push,
//   or staff recording an own-courier parcel, where the store is its own
//   courier) may move an open shipment to any state it reports, in any order.
//   A report of the state the shipment is already in is not a move; it only
//   refreshes the courier's words. What a report makes of a shipment is not
//   always the word itself (`courierReportLanding`): a parcel the courier has
//   and calls `cancelled` or `returned` is `returning`.
// - A parcel on its way back stays `returning` until the store has it, which
//   only staff say (`returned`), or until it reaches the buyer after all. Any
//   other word only refreshes what the courier says.
// - A settled shipment's courier part is over, but couriers correct
//   themselves: a delivered parcel comes back, and a cancelled booking the
//   rider picked up anyway goes on (SHIPMENT_CORRECTIONS). Any other report
//   over a settled shipment is no move: a late or vague one (an open state,
//   `unknown`, or `delivered` over a partial delivery) is recorded and
//   acknowledged; one naming another settled state holds the shipment for
//   staff, who apply it or keep the shipment as it was (`applyCourierReport`
//   in core).
// - The store holds any shipment for staff (`reconcile_required`: a booking
//   whose outcome is unknown, an order or stock update that failed after the
//   courier's word, a courier's report the settled shipment takes no move
//   for). A held shipment takes no courier report; only staff's resolution
//   restores it to a courier state.
//
// The server writes a shipment's status only as a move of this machine
// (`shipmentMove` in core), so every writer (the courier push, the status
// refresh, booking, the fulfilment ledger, staff's delivery outcomes,
// reconciliation) obeys the same rule. A state added to SHIPMENT_STATUSES does
// not compile until it has a row here.
import { defineMachine, type MachineMove } from "./machine";
// A type only: the courier port's schemas never reach code that imports this module.
import type { CourierShipmentStatus } from "./plugins/providers/courier";

/** The normalized shipment states every courier maps its own statuses to (the courier port's `status`, courierShipmentStatusSchema). */
export const COURIER_SHIPMENT_STATUSES = [
  "pending",
  "pickup_assigned",
  "picked_up",
  "pickup_failed",
  "in_transit",
  "out_for_delivery",
  "delivered",
  "partial_delivered",
  "delivery_failed",
  "on_hold",
  "returning",
  "failed",
  "cancelled",
  "returned",
  "unknown",
] as const;

/** The store's own booking states: the row before the courier answered, and a shipment held for staff. */
export const STORE_SHIPMENT_STATUSES = ["creating", "reconcile_required"] as const;

export type ShipmentStatus = CourierShipmentStatus | (typeof STORE_SHIPMENT_STATUSES)[number];

/** A state's tone on a badge, in the dashboard's tone names (`neutral` is no tone). */
export type StateTone = "success" | "info" | "warning" | "attention" | "critical" | "neutral";

export interface StateFacts {
  readonly tone: StateTone;
  /** Settled: delivered, returned or given up. No courier report moves it again. */
  readonly settled: boolean;
}

export const SHIPMENT_STATES: Readonly<Record<ShipmentStatus, StateFacts>> = {
  creating: { tone: "neutral", settled: false },
  reconcile_required: { tone: "attention", settled: false },
  pending: { tone: "info", settled: false },
  pickup_assigned: { tone: "info", settled: false },
  picked_up: { tone: "info", settled: false },
  pickup_failed: { tone: "attention", settled: false },
  in_transit: { tone: "info", settled: false },
  out_for_delivery: { tone: "info", settled: false },
  on_hold: { tone: "attention", settled: false },
  delivery_failed: { tone: "critical", settled: false },
  // On its way back to the store: still with the courier, so stock and cash wait for `returned`.
  returning: { tone: "warning", settled: false },
  unknown: { tone: "neutral", settled: false },
  delivered: { tone: "success", settled: true },
  partial_delivered: { tone: "attention", settled: true },
  returned: { tone: "warning", settled: true },
  cancelled: { tone: "critical", settled: true },
  failed: { tone: "critical", settled: true },
};

/** Who moves a shipment: its courier (or staff for an own-courier parcel), or the store holding and restoring it. */
export type ShipmentActor = "courier" | "store";

/** The settled states: the courier's part is over; only a declared correction moves one (SHIPMENT_CORRECTIONS). */
export const SETTLED_SHIPMENT_STATUSES = COURIER_SHIPMENT_STATUSES.filter((status) => SHIPMENT_STATES[status].settled);

/** The open courier states: a report moves the shipment from one to any courier state. */
const OPEN_COURIER = COURIER_SHIPMENT_STATUSES.filter((status) => !SHIPMENT_STATES[status].settled);

/** The states a booked parcel can still be cancelled in with its courier: nobody has picked it up. */
export const CANCELLABLE_SHIPMENT_STATUSES = ["pending", "pickup_assigned", "pickup_failed"] as const satisfies readonly CourierShipmentStatus[];

/**
 * The words only a courier who has the parcel can say. `on_hold` and
 * `unknown` prove nothing: they are said before a pick-up too.
 */
export const COURIER_HAS_PARCEL_STATUSES = [
  "picked_up", "in_transit", "out_for_delivery", "delivered", "partial_delivered", "delivery_failed", "returning", "returned",
] as const satisfies readonly CourierShipmentStatus[];

/**
 * Days without news after which staff are asked whether a parcel is back: some
 * couriers name no state between the booking and the end, and some parcels are
 * forgotten. A parcel inside the country has arrived or made news within a
 * week. A courier's own time would need the days of the rate the order was
 * priced with kept on the order.
 */
export const SILENT_PARCEL_DAYS = 7;

/** The states a courier report may move: the open courier states and the booking still waiting for the courier's answer. */
const REPORTABLE: readonly ShipmentStatus[] = ["creating", ...OPEN_COURIER];

/** Where a parcel on its way back may go: to the buyer after all, or into the store's hands. */
const FROM_RETURNING: readonly CourierShipmentStatus[] = ["returning", "delivered", "partial_delivered", "returned"];

/**
 * The couriers' corrections of a settled shipment, which are moves: the
 * settled state, and the reports that move it. A delivered parcel comes back;
 * one the courier gave up, or a cancelled booking, goes on once a rider has it
 * after all (`unknown` is no correction: it says nothing happened). Any other
 * report of another state over a settled shipment holds it for staff.
 */
export const SHIPMENT_CORRECTIONS: Readonly<Partial<Record<CourierShipmentStatus, readonly CourierShipmentStatus[]>>> = {
  delivered: ["returning"],
  failed: COURIER_HAS_PARCEL_STATUSES,
  // `returned`: staff have the parcel of a booking that was called off.
  cancelled: [...OPEN_COURIER.filter((status) => status !== "unknown"), "delivered", "partial_delivered", "returned"],
};

/**
 * A move's name: a courier's report is named by the state it reports
 * (`delivered`); the store holds a shipment (`hold`) and restores a held one
 * to a courier state (`restore_delivered`).
 */
export type ShipmentMove = CourierShipmentStatus | "hold" | `restore_${CourierShipmentStatus}`;

const moves = {} as Record<ShipmentMove, MachineMove<ShipmentStatus>>;
for (const to of COURIER_SHIPMENT_STATUSES) {
  // A report of the state the shipment is in names it among the sources: it refreshes the courier's words.
  const corrected = SETTLED_SHIPMENT_STATUSES.filter((from) => SHIPMENT_CORRECTIONS[from]?.includes(to));
  const open = REPORTABLE.filter((from) => from !== "returning" || FROM_RETURNING.includes(to));
  moves[to] = { from: [...open, ...corrected, ...(REPORTABLE.includes(to) ? [] : [to])], to, by: ["courier"] };
}
moves.hold = { from: Object.keys(SHIPMENT_STATES) as ShipmentStatus[], to: "reconcile_required", by: ["store"] };
for (const to of COURIER_SHIPMENT_STATUSES) moves[`restore_${to}`] = { from: ["reconcile_required"], to, by: ["store"] };

export const SHIPMENT_MACHINE = defineMachine<ShipmentStatus, Record<ShipmentMove, MachineMove<ShipmentStatus>>>({
  name: "shipment",
  states: Object.keys(SHIPMENT_STATES) as ShipmentStatus[],
  // A courier booking starts `creating` (its row is written before the courier
  // is called); an own-courier parcel starts `in_transit`, handed over.
  initial: ["creating", "in_transit"],
  // The store may hold any shipment for staff, so no state is final; a settled
  // one leaves by a correction or for that hold, and comes back to a courier state.
  final: [],
  moves,
});

/** The move that writes `to` for `by`, or null when no move of that actor reaches it. */
export function shipmentMoveTo(to: string, by: ShipmentActor): ShipmentMove | null {
  const name = by === "courier" ? to : to === "reconcile_required" ? "hold" : `restore_${to}`;
  const move = SHIPMENT_MACHINE.moves[name as ShipmentMove];
  return move && move.by?.includes(by) ? name as ShipmentMove : null;
}

/** Whether `by` may write `to` over a shipment in `from`: a declared move, or a report of the state it is in. */
export function canWriteShipmentStatus(from: string, to: string, by: ShipmentActor): boolean {
  const move = shipmentMoveTo(to, by);
  return move !== null && SHIPMENT_MACHINE.can(from, move, by);
}

/** The facts of a stored status (any case), or null for a word that is not a state. */
export function shipmentState(status: string | null | undefined): StateFacts | null {
  const key = (status ?? "").trim().toLowerCase();
  return Object.hasOwn(SHIPMENT_STATES, key) ? SHIPMENT_STATES[key as ShipmentStatus] : null;
}

/** The courier's part is over. A word that is not a state is still open: nothing says it ended. */
export function isSettledShipment(status: string | null | undefined): boolean {
  return shipmentState(status)?.settled ?? false;
}

/** Whether `value` is a state a courier reports (the courier port's list). */
export function isCourierShipmentStatus(value: string | null | undefined): value is CourierShipmentStatus {
  return (COURIER_SHIPMENT_STATUSES as readonly string[]).includes(value ?? "");
}

/**
 * What a courier's report of `to` does to a shipment in `from`:
 * - `move`: a declared move (an open shipment, a correction, a re-report),
 *   to `status`;
 * - `record`: a late or vague report over a settled shipment (an open state,
 *   `unknown`, or `delivered` over a partial delivery, which Pathao's
 *   `order.paid` sends): its words are kept, nothing moves, nothing waits;
 * - `hold`: another settled state no correction allows (`failed` over a
 *   delivered parcel, `delivered` over one staff have back): staff decide.
 */
export type CourierReportLanding =
  | { outcome: "move"; status: CourierShipmentStatus }
  | { outcome: "record" | "hold" };

/**
 * `hasParcel`: the courier has said that it has this parcel. Then `cancelled`
 * calls off the delivery, not the parcel; and whatever it says, only staff
 * can say that a parcel is back in the store.
 */
export function courierReportLanding(from: string, to: CourierShipmentStatus, hasParcel: boolean): CourierReportLanding {
  const move = (status: CourierShipmentStatus): CourierReportLanding => ({ outcome: "move", status });
  const comesBack = to === "returned" || to === "returning" || (to === "cancelled" && (hasParcel || from === "delivered" || from === "partial_delivered"));
  switch (from) {
    case "returning": return move(to === "delivered" || to === "partial_delivered" ? to : "returning");
    // The rest of a partly delivered parcel comes back: the state stays, its words are newer.
    case "partial_delivered": if (comesBack) return move("partial_delivered"); break;
    // Staff have the parcel: only that the buyer has it contradicts them.
    case "returned": return to === "returned" ? move("returned") : { outcome: to === "delivered" || to === "partial_delivered" ? "hold" : "record" };
    default: if (comesBack) return move("returning");
  }
  if (canWriteShipmentStatus(from, to, "courier") || !isSettledShipment(from)) return move(to);
  return { outcome: !isSettledShipment(to) || (from === "partial_delivered" && to === "delivered") ? "record" : "hold" };
}

/** One spelling for a courier's status code, however an answer or a notice writes it ("Partial_Delivery", "partial-delivery"). */
export const courierStatusKey = (code: string): string => code.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "_");

/** A code of the courier's system ("in_review", "Pickup_Failed"), not a sentence for a person. */
export const isCourierCode = (words: string): boolean => /^[\p{L}\p{N}]+([._-][\p{L}\p{N}]+)*$/u.test(words.trim()) && /[._-]|^[a-z]/u.test(words.trim());

/** Who carries a parcel: your rider's name, or the courier service; "" when nobody was named. */
export function parcelCarrier(shipment: { providerType?: string | null; providerName?: string | null; courierName?: string | null } | null | undefined): string {
  const name = shipment?.providerType === "manual" ? shipment.courierName : shipment?.providerName ?? shipment?.courierName;
  return name?.trim() ?? "";
}

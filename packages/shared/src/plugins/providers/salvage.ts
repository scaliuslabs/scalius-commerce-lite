// A courier's answer that does not fit its port, read field by field.
//
// The port is strict for the app's author: the harness and `validate` name
// every fault. In a store the courier has already acted when its app answers:
// a parcel is booked, or delivered. Refusing that answer over a word that is
// too long locks an order whose parcel is on its way, and a pushed "delivered"
// comes back with the same fault for ever. So the store keeps what it can
// read, as long as it can read what the answer is about.
//
// Nothing is guessed: a charge that is no whole number of minor units is
// unknown, never rounded, and a state outside the port's list is said in the
// courier's own words. Nothing that guards is mended either: whether a push is
// authentic, and the order it names. Only the operations below are read so. In
// the ports of money every field is money: such an answer stays uncertain.
import type { z } from "zod";
import { asShipmentPaper } from "../../shipment-documents";
import { courierFindSchema, courierShipmentSchema, courierTrackingSchema, courierWebhookSchema } from "./courier";
import { providerDetailsSchema, providerRefSchema } from "./common";
import type { ProviderKind } from "./kinds";

export interface SalvagedAnswer {
  /** What the store goes on with, in the port's shape. */
  answer: Record<string, unknown>;
  /** The fields that were not usable, for the app's author: names of the port's, never a value. */
  fields: string[];
}

type Fields = Record<string, unknown>;
type Mend = (value: unknown, answered: Fields) => unknown;

const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);
const isRef = (value: unknown): value is string => providerRefSchema.safeParse(value).success;
const none: Mend = () => null;
const leftOut: Mend = () => undefined;

const WORDS_MAX = 100;
/** The courier's own words, as many as fit, and never half a character. */
const cut = (words: string) => words.slice(0, WORDS_MAX).replace(/[\uD800-\uDBFF]$/, "");
/** The words beside a state: its own, else the state's word the port does not know. */
const words: Mend = (rawStatus, { status }) => cut(typeof rawStatus === "string" && rawStatus ? rawStatus : typeof status === "string" ? status : "");

/** The facts among the details that are facts; the rest is left out. */
const details: Mend = (value) => isFields(value)
  ? Object.fromEntries(Object.entries(value).filter(([key, fact]) => providerDetailsSchema.safeParse({ [key]: fact }).success))
  : undefined;

/** Each field judged by the port's own schema for it: a usable one stays, another is mended or left out, and named. */
function fieldByField(schema: z.ZodObject, answered: Fields, mends: Record<string, Mend>, fields: string[], at = ""): Fields {
  const kept: Fields = {};
  for (const [name, field] of Object.entries(schema.shape)) {
    const judged = (field as z.ZodType).safeParse(answered[name]);
    if (!judged.success) fields.push(at + name);
    const value = judged.success ? judged.data : mends[name]?.(answered[name], answered);
    if (value !== undefined) kept[name] = value;
  }
  // Its name is the app's own text, and may be anything.
  if (Object.keys(answered).some((name) => !Object.hasOwn(schema.shape, name))) fields.push(`${at}(an unknown key)`);
  // A state nobody knows is said in its own word when the courier gave no other.
  if (fields.includes(`${at}status`) && kept.rawStatus === "") kept.rawStatus = words("", answered);
  return kept;
}

/**
 * Where a parcel is. A word outside the list is `unknown`: the machine records
 * it and moves no order by it. The time only tells two pushes apart, so one
 * that is no time is when the store heard it.
 */
function tracking(value: unknown, fields: string[], at: string): Fields | null {
  if (!isFields(value) || typeof value.status !== "string" || !value.status.trim()) return null;
  return fieldByField(courierTrackingSchema, value, {
    status: () => "unknown", rawStatus: words, updatedAt: () => new Date().toISOString(), details,
  }, fields, at);
}

/** Beside each operation, what its answer is worth nothing without. */
const COURIER_ANSWERS: Record<string, (answered: Fields, fields: string[]) => Fields | null> = {
  /** The parcel's id. The answer itself says that it is booked. */
  createShipment: (answered, fields) => isRef(answered.externalId)
    ? fieldByField(courierShipmentSchema, answered, { trackingId: none, status: () => "pending", rawStatus: words, chargeMinor: none, label: asShipmentPaper, details }, fields)
    : null,
  /** The parcel's id and a word for its state: one the store cannot read may say "cancelled", so it takes nothing over by it. */
  findShipment: (answered, fields) => {
    if (answered.found !== true || !isRef(answered.externalId)) return null;
    const where = tracking(answered.tracking, fields, "tracking.");
    return where && fieldByField(courierFindSchema.options[0], { ...answered, tracking: where }, { trackingId: leftOut, chargeMinor: leftOut, label: asShipmentPaper }, fields);
  },
  /** A word for the parcel's state. */
  trackShipment: (answered, fields) => tracking(answered, fields, ""),
  /** That it is authentic, the parcel's id, and what it reports. An order it names wrongly guards against another's parcel, and one that also turns the push away is no yes: refused. */
  verifyWebhook: (answered, fields) => {
    if (answered.rejectStatus !== undefined || !isRef(answered.externalId) || (answered.orderId !== undefined && !isRef(answered.orderId))) return null;
    const [update, note] = courierWebhookSchema.options;
    if (answered.status === "update") {
      const where = tracking(answered.tracking, fields, "tracking.");
      return where && fieldByField(update, { ...answered, tracking: where }, { eventId: leftOut, reply: leftOut }, fields);
    }
    if (answered.status !== "note" || !isRef(answered.eventId) || !isFields(answered.details)) return null;
    return fieldByField(note, answered, { details, reply: leftOut }, fields);
  },
};

/** What a store keeps of an answer its port refuses, or null: it stays an answer nobody could read. */
export function salvageProviderAnswer(kind: ProviderKind, operation: string, answered: unknown): SalvagedAnswer | null {
  const read = kind === "courier" && Object.hasOwn(COURIER_ANSWERS, operation) ? COURIER_ANSWERS[operation] : undefined;
  const fields: string[] = [];
  const answer = read && isFields(answered) ? read(answered, fields) : null;
  return answer && { answer, fields };
}

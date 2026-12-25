/**
 * Warranty policies and claims (Wave B §5). Pure: the dashboard, the API and
 * the storefront share the vocabulary and bounds, and `warrantyExpiresAt` is
 * the same date arithmetic the `order_item_warranties` trigger runs in SQLite.
 */
import { defineMachine, movesByTarget } from "./machine";

/**
 * Stored as the SQLite date modifier word, so the trigger builds
 * `'+' || duration_value || ' ' || duration_unit` with no `CASE`.
 */
export const WARRANTY_DURATION_UNITS = ["days", "months", "years"] as const;
export type WarrantyDurationUnit = (typeof WARRANTY_DURATION_UNITS)[number];

/**
 * A duration as editors, APIs and readers name it: a period unit, or
 * `lifetime` (no end date, never expires; its `durationValue` is null).
 */
export const WARRANTY_DURATION_KINDS = [...WARRANTY_DURATION_UNITS, "lifetime"] as const;
export type WarrantyDurationKind = (typeof WARRANTY_DURATION_KINDS)[number];

/**
 * How a lifetime policy and revision are stored (0215): `lifetime = 1` with
 * the longest period in the duration columns, whose CHECKs SQLite cannot
 * widen on a referenced table. A reader that predates `lifetime` shows 120
 * years; every reader here reads `lifetime` first.
 */
export const WARRANTY_LIFETIME_STORAGE = { durationValue: 120, durationUnit: "years" } as const;

/** A duration as stored: the period columns and the `lifetime` flag. */
export interface StoredWarrantyDuration {
  durationValue: number;
  durationUnit: string;
  lifetime: number | boolean;
}

/** A duration as read: `{ durationUnit: "lifetime", durationValue: null }` for a lifetime one. */
export interface WarrantyDuration {
  durationValue: number | null;
  durationUnit: WarrantyDurationKind;
}

/** The stored columns for a duration (`WARRANTY_LIFETIME_STORAGE` for lifetime). */
export function storedWarrantyDuration(duration: WarrantyDuration): { durationValue: number; durationUnit: WarrantyDurationUnit; lifetime: 0 | 1 } {
  if (duration.durationUnit === "lifetime") return { ...WARRANTY_LIFETIME_STORAGE, lifetime: 1 };
  return { durationValue: duration.durationValue ?? 0, durationUnit: duration.durationUnit, lifetime: 0 };
}

/** A stored duration as read: lifetime first, else the period. */
export function readWarrantyDuration(stored: StoredWarrantyDuration): WarrantyDuration {
  if (stored.lifetime === 1 || stored.lifetime === true) return { durationValue: null, durationUnit: "lifetime" };
  return { durationValue: stored.durationValue, durationUnit: stored.durationUnit as WarrantyDurationUnit };
}

/** Who honours the warranty: the manufacturer/brand or the store itself. */
export const WARRANTY_PROVIDERS = ["brand", "store"] as const;
export type WarrantyProvider = (typeof WARRANTY_PROVIDERS)[number];

/** Lengths count Unicode code points (SQLite `length()`). */
export const WARRANTY_LIMITS = {
  nameLength: 80,
  termsLength: 4_000,
  durationValue: { min: 1, max: 120 },
  /** `replacement_days` is 0–90 or NULL (no replacement window). */
  replacementDays: { min: 0, max: 90 },
} as const;

/**
 * An app-issued record's buyer-facing id (`8K4-XP2-MN9`): nine random
 * characters from an alphabet without look-alikes (no 0, O, 1, I or L), in
 * groups of three. Random, never derived from the order, and checked against
 * every other record's before it is kept.
 */
export const WARRANTY_CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const WARRANTY_CODE_PATTERN = /^[2-9A-HJKMNP-Z]{3}-[2-9A-HJKMNP-Z]{3}-[2-9A-HJKMNP-Z]{3}$/;

export function isWarrantyCode(value: unknown): value is string {
  return typeof value === "string" && WARRANTY_CODE_PATTERN.test(value);
}

/** A new code from nine random bytes (the alphabet has 31 characters; rejection keeps it uniform). */
export function newWarrantyCode(random: (size: number) => Uint8Array = (size) => crypto.getRandomValues(new Uint8Array(size))): string {
  const out: string[] = [];
  const limit = 256 - (256 % WARRANTY_CODE_ALPHABET.length);
  while (out.length < 9) {
    for (const byte of random(16)) {
      if (byte >= limit) continue;
      out.push(WARRANTY_CODE_ALPHABET[byte % WARRANTY_CODE_ALPHABET.length]!);
      if (out.length === 9) break;
    }
  }
  return `${out.slice(0, 3).join("")}-${out.slice(3, 6).join("")}-${out.slice(6).join("")}`;
}

export const WARRANTY_CLAIM_STATUSES = ["open", "in_progress", "resolved", "rejected"] as const;
export type WarrantyClaimStatus = (typeof WARRANTY_CLAIM_STATUSES)[number];

/**
 * A warranty claim, moved by staff only. By design staff may move a claim
 * from any state to any other (start work, resolve, decline, reopen a closed
 * one), always at the version they loaded; nothing else is refused by the
 * state. Reopening (to `open` or `in_progress`) also needs the warranty's
 * open-claim slot to be free. Every claim opens `open`, whoever opens it.
 * Apps read a claim's status (the warranty representation's `claim`) and
 * never move it.
 */
export const WARRANTY_CLAIM_MACHINE = defineMachine({
  name: "warranty claim",
  states: WARRANTY_CLAIM_STATUSES,
  initial: ["open"],
  // A closed claim can be reopened, so no state is final.
  final: [],
  moves: movesByTarget(Object.fromEntries(WARRANTY_CLAIM_STATUSES.map((from) => [
    from,
    WARRANTY_CLAIM_STATUSES.filter((to) => to !== from),
  ])) as Record<WarrantyClaimStatus, WarrantyClaimStatus[]>),
});

export const WARRANTY_CLAIM_RESOLUTIONS = ["repair", "replacement", "refund", "other"] as const;
export type WarrantyClaimResolution = (typeof WARRANTY_CLAIM_RESOLUTIONS)[number];

export const WARRANTY_CLAIM_OPENERS = ["customer", "guest_receipt", "staff"] as const;
export type WarrantyClaimOpener = (typeof WARRANTY_CLAIM_OPENERS)[number];

export function isWarrantyDurationKind(value: unknown): value is WarrantyDurationKind {
  return typeof value === "string" && (WARRANTY_DURATION_KINDS as readonly string[]).includes(value);
}

export function isWarrantyProvider(value: unknown): value is WarrantyProvider {
  return typeof value === "string" && (WARRANTY_PROVIDERS as readonly string[]).includes(value);
}

export function isWarrantyClaimStatus(value: unknown): value is WarrantyClaimStatus {
  return typeof value === "string" && (WARRANTY_CLAIM_STATUSES as readonly string[]).includes(value);
}

export function isWarrantyClaimResolution(value: unknown): value is WarrantyClaimResolution {
  return typeof value === "string" && (WARRANTY_CLAIM_RESOLUTIONS as readonly string[]).includes(value);
}

export function isWarrantyDurationValue(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value)
    && value >= WARRANTY_LIMITS.durationValue.min && value <= WARRANTY_LIMITS.durationValue.max;
}

export function isWarrantyReplacementDays(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value)
    && value >= WARRANTY_LIMITS.replacementDays.min && value <= WARRANTY_LIMITS.replacementDays.max;
}

const SECONDS_PER_DAY = 86_400;

function assertEpochSeconds(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("Warranty dates are non-negative integer epoch seconds.");
  }
}

/**
 * The warranty end as SQLite computes it in the trigger:
 * `unixepoch(start, 'unixepoch', '+<value> <unit>')`.
 *
 * - `days`: `start + value · 86400`.
 * - `months`/`years`: add to the UTC month/year and keep the day of month and
 *   time; a day past the end of the target month overflows into the next month
 *   (SQLite's default "ceiling" behaviour): Jan 31 + 1 month = Mar 3 (Mar 2 in
 *   a leap year), Feb 29 + 1 year = Mar 1.
 *
 * Postgres `+ interval '1 month'` clamps to the month end instead (Feb 28), so
 * the Postgres trigger must reproduce this overflow for parity (W3).
 */
export function warrantyExpiresAt(startEpochSeconds: number, value: number, unit: WarrantyDurationUnit): number {
  assertEpochSeconds(startEpochSeconds);
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("Warranty duration is a non-negative integer.");
  if (unit === "days") return startEpochSeconds + value * SECONDS_PER_DAY;
  const start = new Date(startEpochSeconds * 1000);
  const months = unit === "months" ? value : value * 12;
  const end = new Date(0);
  // setUTCFullYear normalizes an out-of-range month and day exactly like SQLite's
  // computeJD: months carry into years, then extra days roll into the next month.
  end.setUTCFullYear(start.getUTCFullYear(), start.getUTCMonth() + months, start.getUTCDate());
  end.setUTCHours(start.getUTCHours(), start.getUTCMinutes(), start.getUTCSeconds(), 0);
  return Math.floor(end.getTime() / 1000);
}

/**
 * The end of a warranty that starts at `start`: `warrantyExpiresAt` for a
 * period, null for a lifetime one (it never ends).
 */
export function warrantyEndsAt(startEpochSeconds: number, duration: WarrantyDuration): number | null {
  if (duration.durationUnit === "lifetime") return null;
  return warrantyExpiresAt(startEpochSeconds, duration.durationValue ?? 0, duration.durationUnit);
}

/** Whether a warranty is active at `nowEpochSeconds`: not voided, and lifetime (`expiresAt` null) or `expires_at > now`. */
export function isWarrantyActive(
  warranty: { expiresAt: number | null; voidedAt: number | null },
  nowEpochSeconds: number,
): boolean {
  return warranty.voidedAt === null && (warranty.expiresAt === null || warranty.expiresAt > nowEpochSeconds);
}

export interface WarrantyLabelInput {
  durationValue: number | null;
  durationUnit: WarrantyDurationKind;
  provider: WarrantyProvider;
  replacementDays: number | null;
}

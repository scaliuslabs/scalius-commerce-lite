// Delivery providers and shipments. Every courier is an app's, reached
// through the one courier port (./couriers/port.ts): a provider row's `type`
// names the courier, the request's couriers resolve it, and nothing here
// branches on which courier it is.
import { cashForDueMinor } from "@scalius/shared/currency-policy";
import { orderDueMinor } from "@scalius/shared/order-due";
import { DEFAULT_SHIPPING_PROFILE_ID, deliveryProviders, deliveryShipments, orders, orderItems, currentLineEntries, products, productVariants, shippingProfiles, ShipmentStatus, type Order } from "@scalius/database/schema";
import { fromMinor } from "@scalius/shared/money";
import { DELIVERY_HIERARCHY_COUNTRY } from "@scalius/shared/markets";
import { takesCashAtDoor } from "@scalius/shared/order-payment-methods";
import { declaredCourierBookingOptions, providerServesCountry } from "@scalius/shared/plugins/providers";
import {
  providerErrorOf,
  type CourierShipment,
  type CourierShipmentInput,
  type CourierShipmentStatus,
  type ProviderAnswer,
} from "@scalius/shared/plugins/providers";

import type { Database } from "@scalius/database/client";
import { buildBatchGuard, isBatchGuardError, safeBatch } from "@scalius/database/client";
import {
  COURIER_REPORT_HELD,
  PROVIDER_OUTCOME_UNKNOWN,
  type BookedParcel,
  type MerchantOrderShipmentLookup,
  type ShipmentOptions,
  type ShipmentResult,
} from "./types";
import { and, eq, desc, getTableColumns, isNull, sql, type SQL } from "drizzle-orm";
import { nanoid } from "nanoid";
import { NotFoundError, ValidationError, ServiceUnavailableError, ConflictError } from "@scalius/core/errors";
import {
  assertNoActivePaymentSessionAttempt,
  assertNoRefundLocksOrder,
  assertNoActiveShipmentClaim,
  foldBuyerOrderLines,
  isShipmentClaimLeaseLive,
  orderLineOrder,
  orderPaymentPlanStatusSql,
  requeueShipmentClaimParkedPaymentEvents,
  shipmentClaimShipmentStatusSql,
  unitsLeftSql,
  writeOrderRow,
  writeOrderRows,
} from "../order-kernel";
import { assertOrderStockCoverable, InventoryLocationShortfallError } from "../inventory";
import { getDeliveryProviderReadinessSummary } from "./provider-readiness";
import type { DeliveryProviderReadinessSummary } from "./provider-readiness";
import type { Courier, CourierCall, CourierRow, CourierSetup } from "./couriers/port";
import { courierFor, type CourierProvidersSource } from "./couriers/registry";
import { readinessMessages } from "@scalius/shared/readiness";
import { parcelOriginSql, readParcelCustoms, type ParcelOrigin } from "./customs";
import { shippingWeightGrams } from "./profile-pricing";
import { shipmentMove } from "./shipment-move";
import { applyCourierReport } from "./courier-report";
import { parcelUnchanged } from "./silent-parcels";
import { deleteShipmentDocuments, type ParcelPaper, presentShipmentDocuments, readLabel, shipmentDocumentsSql } from "./shipment-documents";

type ShipmentInternalOptions = {
  shipmentId?: string;
  /** The request's couriers (the active apps'); absent: none. */
  couriers?: CourierProvidersSource;
};

/** A paper to keep once the booking is written (`paperRow` with it, then `storePaper`). */
type BroughtPaper = { paper?: ParcelPaper };

type DeliveryProviderActionReadiness =
  | {
    ready: true;
    provider: NonNullable<Awaited<ReturnType<typeof getDeliveryProvider>>>;
    courier: Courier;
    /** The courier's settings for this row, read once for the action. */
    settings: unknown;
    summary: DeliveryProviderReadinessSummary;
  }
  | {
    ready: false;
    provider: Awaited<ReturnType<typeof getDeliveryProvider>> | null;
    summary?: DeliveryProviderReadinessSummary;
    message: string;
  };

export const ORDER_SHIPMENT_LIST_LIMIT = 100;

function mergeShipmentMetadata(
  existing: string | null | undefined,
  next: Record<string, unknown>,
): string {
  let parsed: Record<string, unknown> = {};
  if (existing) {
    try {
      const value = JSON.parse(existing);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        parsed = value as Record<string, unknown>;
      }
    } catch {
      parsed = {};
    }
  }

  return JSON.stringify({ ...parsed, ...next });
}

/**
 * Where the parcel goes, from the saved order's address snapshot: the
 * recipient (the contact unless another was given) and the postal address as
 * a webhook representation states it, with the store's place ids and names
 * (Bangladesh) beside it.
 */
function shipmentRecipient(order: Order): CourierShipmentInput["recipient"] {
  // A shipped order always has a phone (the shared contact rule); fail closed if not.
  const phone = order.shippingPhone ?? order.customerPhone;
  if (!phone) throw new ValidationError("This order has no phone number for the courier. Add one to the order first.");
  return {
    name: order.shippingName ?? order.customerName,
    phone,
    company: order.shippingCompany ?? null,
    line1: order.shippingAddress ?? null,
    line2: order.shippingAddressLine2 ?? null,
    dependentLocality: order.shippingDependentLocality ?? null,
    locality: order.shippingLocality ?? order.cityName ?? null,
    adminArea: order.shippingAdminArea ?? null,
    postalCode: order.shippingPostalCode ?? null,
    // Written before 0113 without a country, an address is Bangladesh's.
    countryCode: order.shippingCountryCode ?? (order.shippingAddress?.trim() ? DELIVERY_HIERARCHY_COUNTRY : null),
    placeIds: { city: order.city ?? null, zone: order.zone ?? null, area: order.area ?? null },
    placeNames: { city: order.cityName ?? order.shippingLocality ?? null, zone: order.zoneName ?? null, area: order.areaName ?? null },
  };
}

/** Why a courier is not offered for an order shipping to `country` (merchant-facing). */
export function courierCountryMessage(label: string, country: string | null): string {
  return country
    ? `${label} doesn't deliver to ${country}. Ship this order another way.`
    : `${label} needs a delivery address.`;
}

/**
 * A row's courier and its setup. A courier this request cannot use (an app
 * that is no longer active, or an unknown type) is a blocked setup, never a
 * call.
 */
async function readCourierSetup(
  provider: CourierRow,
  encryptionKey: string | undefined,
  couriers: CourierProvidersSource | undefined,
): Promise<{ courier: Courier | null; setup: CourierSetup }> {
  const courier = await courierFor(couriers, provider.type);
  if (courier) return { courier, setup: await courier.setup(provider, encryptionKey) };
  return {
    courier: null,
    setup: {
      settings: null,
      error: `Unsupported provider type: ${provider.type}`,
      readiness: getDeliveryProviderReadinessSummary({
        type: provider.type,
        isActive: provider.isActive,
      }),
    },
  };
}

/** Why a row's courier cannot be called: fixed text, never a value. */
function setupFailureMessage(setup: CourierSetup): string {
  const reason = setup.error ?? "Delivery provider setup is incomplete or unreadable.";
  return `Failed to create provider: ${setup.unreadable ? `Invalid credentials format: ${reason}` : reason}`;
}

/** The courier and settings of a row whose setup can be read, else a 503. */
async function requireCourierSettings(
  provider: CourierRow,
  encryptionKey: string | undefined,
  couriers: CourierProvidersSource | undefined,
): Promise<{ courier: Courier; settings: unknown }> {
  const { courier, setup } = await readCourierSetup(provider, encryptionKey, couriers);
  if (!courier || setup.settings === null) {
    console.error("[delivery] could not read provider setup", { providerType: provider.type, providerId: provider.id });
    throw new ServiceUnavailableError(setupFailureMessage(setup));
  }
  return { courier, settings: setup.settings };
}

function courierCall(settings: unknown, db: Database): CourierCall {
  return { settings, signal: new AbortController().signal, db };
}

/** How long staff wait for a courier's answer to a cancel. */
const CANCEL_LIMIT_MS = 10_000;

/**
 * Asks a courier to cancel a booking of its own. Changes nothing here: the
 * caller applies a "cancelled". A courier that refuses is asked where the
 * parcel is: one it cancelled already (staff ask again, its first answer was
 * lost) is its yes, whatever words it refuses with. Any other certain refusal is its no; any
 * other failure leaves open whether it heard the request (`no_answer`). The
 * key is the booking's, so asking again is the same request.
 */
export async function askCourierToCancel(
  db: Database,
  shipment: { id: string; providerId: string; externalId: string },
  encryptionKey: string | undefined,
  couriers: CourierProvidersSource | undefined,
): Promise<{ outcome: "cancelled" | "refused" | "requested" | "no_answer"; message: string | null; courierName: string }> {
  const provider = await getDeliveryProvider(db, shipment.providerId);
  if (!provider) throw new NotFoundError("This parcel's courier is no longer connected. Cancel it in your courier account.");
  const { courier, settings } = await requireCourierSettings(provider, encryptionKey, couriers);
  if (!courier.cancelShipment) throw new ValidationError(`${courier.label} can't be asked from here. Cancel the parcel in your ${courier.label} account.`);
  // One limit for both questions: staff wait this long at most.
  const call = { ...courierCall(settings, db), signal: AbortSignal.timeout(CANCEL_LIMIT_MS) };
  const answer = await courier.cancelShipment({ externalId: shipment.externalId, idempotencyKey: `cancel:${shipment.id}`, reason: null }, call)
    .then(({ outcome, message }) => ({ outcome, message: message?.trim() || null }), (error: unknown) => {
      const failure = providerErrorOf(error);
      if (!failure) console.error("[delivery] a courier's cancel failed", { shipmentId: shipment.id, courier: courier.id, error: error instanceof Error ? error.name : typeof error });
      return { outcome: failure?.category === "declined" ? "refused" as const : "no_answer" as const, message: failure?.message ?? null };
    });
  const now = answer.outcome === "refused" ? await courier.trackShipment({ externalId: shipment.externalId }, call).catch(() => null) : null;
  return now?.status === ShipmentStatus.CANCELLED
    ? { outcome: "cancelled", message: now.rawStatus, courierName: courier.label }
    : { ...answer, courierName: courier.label };
}

/** Whether a setup may be switched on: the courier's own blockers, thrown as one validation error. */
export async function assertDeliveryProviderActivatable(
  provider: Pick<CourierRow, "type">,
  encryptionKey: string | undefined,
  couriers?: CourierProvidersSource,
): Promise<void> {
  const { setup } = await readCourierSetup({
    id: "",
    isActive: true,
    credentials: "{}",
    config: "{}",
    ...provider,
  }, encryptionKey, couriers);
  const blockers = setup.readiness.activationBlockers;
  if (blockers.length === 0) return;
  throw new ValidationError("Delivery provider cannot be activated until required setup is complete.", { blockers });
}

/** A delivery provider row's readiness, as settings and shipment actions judge it. */
export async function getDeliveryProviderReadiness(
  provider: CourierRow,
  encryptionKey: string | undefined,
  couriers?: CourierProvidersSource,
): Promise<DeliveryProviderReadinessSummary> {
  return (await readCourierSetup(provider, encryptionKey, couriers)).setup.readiness;
}

function providerActionFailureMessage(
  providerId: string,
  summary: DeliveryProviderReadinessSummary,
): string {
  // What keeps it from booking; a connection test's outcome advises, it never blocks.
  const blockerMessages = readinessMessages({
    ...summary,
    issues: summary.issues.filter((issue) => issue.code !== "untested" && issue.code !== "test_failed"),
  });
  return `Delivery provider ${providerId} is not ready for shipment creation: ${blockerMessages.join(" ")}`;
}

export async function getDeliveryProviderActionReadiness(
  db: Database,
  providerId: string,
  encryptionKey?: string,
  couriers?: CourierProvidersSource,
): Promise<DeliveryProviderActionReadiness> {
  const provider = await getDeliveryProvider(db, providerId);
  if (!provider) {
    return {
      ready: false,
      provider: null,
      message: `Delivery provider ${providerId} was not found.`,
    };
  }

  const { courier, setup } = await readCourierSetup(provider, encryptionKey, couriers);
  if (setup.unreadable) {
    return {
      ready: false,
      provider,
      message: `Delivery provider ${providerId} is not ready for shipment creation: ${setup.error}`,
    };
  }
  const summary = setup.readiness;
  if (!courier || !summary.active || setup.settings === null) {
    return {
      ready: false,
      provider,
      summary,
      message: providerActionFailureMessage(providerId, summary),
    };
  }

  return { ready: true, provider, courier, settings: setup.settings, summary };
}

export async function markShipmentReconciliationRequired(
  db: Database,
  shipmentId: string,
  reason: string,
  data?: ShipmentResult["data"],
  error?: unknown,
  /** The parcel as the courier booked it: its charge, tracking page and label wait with it. */
  booking?: BookedParcel,
): Promise<void> {
  const existing = await db
    .select({ metadata: deliveryShipments.metadata, orderId: deliveryShipments.orderId })
    .from(deliveryShipments)
    .where(eq(deliveryShipments.id, shipmentId))
    .get();
  if (!existing) return;

  const errorMessage = error instanceof Error ? error.message : error ? String(error) : undefined;
  await writeOrderRows(db, existing.orderId, [shipmentMove(db, ShipmentStatus.RECONCILE_REQUIRED, "store", eq(deliveryShipments.id, shipmentId), {
      ...(data?.externalId !== undefined ? { externalId: data.externalId } : {}),
      ...(data?.trackingId !== undefined ? { trackingId: data.trackingId } : {}),
      ...(booking?.trackingUrl ? { trackingUrl: booking.trackingUrl } : {}),
      ...(booking?.courierChargeMinor === undefined ? {} : { courierChargeMinor: booking.courierChargeMinor }),
      ...(booking?.labelUrl ? { labelUrl: booking.labelUrl } : {}),
      rawStatus: reason,
      metadata: mergeShipmentMetadata(existing.metadata, {
        ...(data?.metadata ?? {}),
        reconciliation: {
          required: true,
          reason,
          ...(data?.status ? { providerStatus: data.status } : {}),
          ...(booking ? { rawProviderStatus: booking.rawStatus } : {}),
          error: errorMessage,
          detectedAt: new Date().toISOString(),
        },
      }),
  })]);
}

/**
 * Get all providers from the database
 */
export async function getDeliveryProviders(
  db: Database,
  options?: { limit: number; offset: number },
) {
  const query = db
    .select()
    .from(deliveryProviders)
    .orderBy(desc(deliveryProviders.updatedAt));
  if (!options) return query;
  return query
    .limit(Math.max(1, Math.min(options.limit, 11)))
    .offset(Math.max(0, options.offset));
}

/**
 * Get provider by ID
 */
export async function getDeliveryProvider(db: Database, id: string) {
  const [provider] = await db
    .select()
    .from(deliveryProviders)
    .where(eq(deliveryProviders.id, id));

  return provider;
}

/**
 * Save provider to database (create or update)
 */
/**
 * Saves a merchant's courier: its name, the app courier it uses and whether
 * it is on. The courier's keys and options live in the app's settings; the
 * row carries none. Switching it on checks the courier's readiness first.
 */
export async function saveDeliveryProvider(
  db: Database,
  provider: { id: string; name: string; type: string; isActive: boolean },
  encryptionKey: string | undefined,
  couriers?: CourierProvidersSource,
) {
  const providerId = provider.id || nanoid();
  if (provider.isActive) await assertDeliveryProviderActivatable({ type: provider.type }, encryptionKey, couriers);
  const existingProvider = await getDeliveryProvider(db, providerId);
  if (existingProvider) {
    await db
      .update(deliveryProviders)
      .set({
        name: provider.name,
        type: provider.type,
        isActive: provider.isActive,
        updatedAt: sql`unixepoch()`,
      })
      .where(eq(deliveryProviders.id, providerId));
  } else {
    await db.insert(deliveryProviders).values({
      id: providerId,
      name: provider.name,
      type: provider.type,
      isActive: provider.isActive,
      credentials: "{}",
      config: "{}",
      createdAt: sql`unixepoch()`,
      updatedAt: sql`unixepoch()`,
    });
  }
  return { ...provider, id: providerId };
}

/**
 * Runs a courier's connection test with a row's settings. The answer is the
 * app's own, merchant-safe (the host masks provider messages), whether the
 * test ran or the provider refused it; its adapter keeps the outcome.
 */
async function testCourierConnection(
  courier: Courier,
  settings: unknown,
  db: Database,
): Promise<{ success: boolean; message: string }> {
  if (!courier.testConnection) {
    return { success: false, message: `${courier.label} does not offer a connection test.` };
  }
  try {
    const result = await courier.testConnection({}, courierCall(settings, db));
    return { success: result.ok, message: result.message };
  } catch (error) {
    const failure = providerErrorOf(error);
    if (!failure) throw error;
    return { success: false, message: failure.message };
  }
}

/**
 * Tests a saved courier with its app. Answers what the dashboard shows: the
 * app's own answer (passed, failed or refused), or the setup to finish
 * before a test can run. An unexpected failure is thrown, never returned.
 */
export async function testDeliveryProvider(
  db: Database,
  id: string,
  encryptionKey?: string,
  couriers?: CourierProvidersSource,
) {
  const provider = await getDeliveryProvider(db, id);
  if (!provider) {
    throw new NotFoundError(`Provider with ID ${id} not found`);
  }

  if (!encryptionKey) {
    throw new ServiceUnavailableError("CREDENTIAL_ENCRYPTION_KEY is required to test provider readiness.");
  }
  // Why the test can't run is the setup to finish, said as the courier's settings say it.
  const { courier, setup } = await readCourierSetup(provider, encryptionKey, couriers);
  if (setup.unreadable) return { success: false, message: setup.error ?? "Delivery provider credentials cannot be read." };
  const blockers = setup.readiness.activationBlockers;
  if (blockers.length > 0) return { success: false, message: blockers.map((blocker) => blocker.message).join(" ") };
  if (!courier || setup.settings === null) {
    return { success: false, message: setup.error ?? "Delivery provider setup is incomplete or unreadable." };
  }
  return testCourierConnection(courier, setup.settings, db);
}

/**
 * Asks the courier whether it booked this order (its `findShipment`):
 * positive-only, so anything but a confirmation keeps the recovery lock.
 * Couriers without a lookup answer so without reading their setup.
 */
export async function lookupShipmentByMerchantOrderId(
  db: Database,
  providerId: string,
  merchantOrderId: string,
  encryptionKey?: string,
  couriers?: CourierProvidersSource,
): Promise<MerchantOrderShipmentLookup & BroughtPaper> {
  const provider = await getDeliveryProvider(db, providerId);
  if (!provider) throw new NotFoundError("Delivery provider not found");
  const courier = await courierFor(couriers, provider.type);
  // An app courier that is not loaded may have a lookup: that proves nothing.
  if (!courier) {
    return {
      confirmed: false,
      reason: "unavailable",
      message: `${provider.type} is not available right now, so the order ID could not be looked up. The recovery lock remains active.`,
    };
  }
  if (!courier.findShipment) {
    return {
      confirmed: false,
      reason: "unsupported",
      message: `${provider.type} does not support lookup by the order ID. Confirm the outcome in the courier portal or with courier support.`,
    };
  }
  // Unreadable courier settings prove nothing either.
  let settings: unknown;
  try {
    ({ settings } = await requireCourierSettings(provider, encryptionKey, couriers));
  } catch (error) {
    if (!(error instanceof ServiceUnavailableError)) throw error;
    return { confirmed: false, reason: "unavailable", message: `${error.message} The recovery lock remains active.` };
  }
  let found: ProviderAnswer<"courier", "findShipment">;
  try {
    found = await courier.findShipment({ orderId: merchantOrderId }, courierCall(settings, db));
  } catch (error) {
    const failure = providerErrorOf(error);
    if (!failure) throw error;
    return { confirmed: false, reason: "unavailable", message: `${failure.message} The recovery lock remains active.` };
  }
  if (!found.found) return { confirmed: false, reason: "not_found", message: found.message };
  const trackingId = found.trackingId ?? found.externalId;
  const { labelUrl, paper } = readLabel(courier, found.label);
  return {
    confirmed: true,
    courier: courier.label,
    status: found.tracking.status,
    rawStatus: found.tracking.rawStatus,
    ...(paper ? { paper } : {}),
    booking: {
      ...(found.externalId ? { externalId: found.externalId } : {}),
      ...(trackingId ? { trackingId, ...(courier.trackingUrl ? { trackingUrl: courier.trackingUrl(trackingId) } : {}) } : {}),
      ...(typeof found.chargeMinor === "number" ? { courierChargeMinor: found.chargeMinor } : {}),
      ...(labelUrl ? { labelUrl } : {}),
    },
  };
}

/**
 * What the next parcel holds: the units still to ship, as the buyer's rows
 * ("Shark Card x2, Guide x1": a kit's item charged as two lines is one,
 * `foldBuyerOrderLines`), and their weight as the checkout weighs them. Null
 * when no unit has a weight, its profile's or the store's default included.
 */
export async function readParcel(
  db: Database,
  orderId: string,
  /** Read with it for a courier that declares customs: the place the parcel leaves from (`parcelOriginSql`). */
  from: SQL<string | null> = sql<string | null>`NULL`,
): Promise<{ itemCount: number; itemDescription: string; weightGrams: number | null; origin: ParcelOrigin | null }> {
  const lines = await db
    .select({
      id: orderItems.id,
      from,
      variantId: orderItems.variantId,
      properties: currentLineEntries,
      unitPriceMinor: orderItems.unitPriceMinor,
      quantity: orderItems.quantity,
      left: unitsLeftSql(),
      productName: products.name,
      weight: productVariants.weight,
      defaultWeight: sql<number | null>`coalesce(${shippingProfiles.defaultWeightGrams}, (SELECT store.default_weight_grams FROM ${shippingProfiles} AS store WHERE store.id = ${DEFAULT_SHIPPING_PROFILE_ID}))`,
    })
    .from(orderItems)
    .leftJoin(products, eq(products.id, orderItems.productId))
    .leftJoin(productVariants, eq(productVariants.id, orderItems.variantId))
    .leftJoin(shippingProfiles, eq(shippingProfiles.id, products.shippingProfileId))
    .where(and(eq(orderItems.orderId, orderId), eq(orderItems.fulfillmentType, "ship")))
    .orderBy(...orderLineOrder());
  const left = new Map(lines.map((line) => [line.id, line.left]));
  const rows = foldBuyerOrderLines(lines)
    .map((row) => ({ name: row.productName || "Product", quantity: row.lineIds.reduce((sum, id) => sum + (left.get(id) ?? 0), 0) }))
    .filter((row) => row.quantity > 0);
  return {
    itemCount: rows.reduce((sum, row) => sum + row.quantity, 0),
    itemDescription: rows.map((row) => `${row.name} x${row.quantity}`).join(", "),
    weightGrams: Math.round(lines.reduce((sum, line) => sum + shippingWeightGrams(line.weight, line.defaultWeight) * line.left, 0)) || null,
    origin: lines[0]?.from ? JSON.parse(lines[0].from) as ParcelOrigin : null,
  };
}

/** The service of the rate the buyer chose, for the courier that named it; another courier knows nothing of it. */
function chosenService(shippingRate: string | null, courierId: string): string | null {
  if (!shippingRate) return null;
  const { courier, service } = JSON.parse(shippingRate) as { courier: string; service: string };
  return courier === courierId ? service : null;
}

/**
 * Why a booking's options cannot go to this courier, or null: a key it does
 * not declare (`bookingOptions`), or a value outside its declaration. Checked
 * before anything about the order is written (the bulk ship's claim included).
 */
export function refusedBookingOptions(
  courier: Pick<Courier, "label" | "bookingOptions">,
  chosen: ShipmentOptions["bookingOptions"] | undefined,
): string | null {
  const kept = declaredCourierBookingOptions(courier.bookingOptions, chosen);
  const refused = Object.keys(chosen ?? {}).filter((key) => !(key in kept));
  return refused.length === 0 ? null
    : `${courier.label} does not take ${refused.map((key) => `"${key}"`).join(", ")} as given. Choose only the booking options it offers.`;
}

/**
 * The order ID a courier records with a booking. A courier takes one only
 * once (Steadfast refuses a repeated invoice) and looks a booking up by it,
 * so a booking after the order's first adds the end of its own shipment id.
 */
function courierReference(orderId: string, shipmentId: string, first: boolean): string {
  return first ? orderId : `${orderId}-${shipmentId.slice(-COURIER_REFERENCE_CODE_LENGTH)}`;
}
export const COURIER_REFERENCE_CODE_LENGTH = 8;

/**
 * Asks a courier to book an order's parcel. Its "creating" row is written
 * first, so a booking whose answer is lost is known. A yes comes back as
 * `booking`, still to be written: its caller commits it with everything it
 * changes on the order (fulfilment `commitCourierBooking`).
 */
export async function createShipment(
  db: Database,
  orderId: string,
  providerId: string,
  options?: ShipmentOptions,
  encryptionKey?: string,
  internalOptions?: ShipmentInternalOptions,
): Promise<ShipmentResult & BroughtPaper> {
  // Get order
  const [order] = await db
    .select({ ...getTableColumns(orders), paymentPlanStatus: orderPaymentPlanStatusSql(orderId) })
    .from(orders)
    .where(eq(orders.id, orderId));

  if (!order) {
    return {
      success: false,
      code: "order_gone",
      message: `Order with ID ${orderId} not found`,
    };
  }

  const providerReadiness = await getDeliveryProviderActionReadiness(db, providerId, encryptionKey, internalOptions?.couriers);
  if (!providerReadiness.ready) {
    return {
      success: false,
      code: "courier_not_ready",
      message: providerReadiness.message,
    };
  }
  const { provider, courier, settings } = providerReadiness;

  const recipient = shipmentRecipient(order);
  // A courier never books outside its countries (the order page hides it for such an order).
  if (!providerServesCountry(courier.countries, recipient.countryCode)) {
    return { success: false, code: "courier_country", message: courierCountryMessage(courier.label, recipient.countryCode) };
  }
  const refusedOptions = refusedBookingOptions(courier, options?.bookingOptions);
  if (refusedOptions) return { success: false, code: "courier_options", message: refusedOptions };
  const bookingOptions = declaredCourierBookingOptions(courier.bookingOptions, options?.bookingOptions);
  const preflightFailure = await courier.preflight?.(recipient, db);
  if (preflightFailure) return { success: false, code: "courier_places", message: preflightFailure };

  // Booking ships the order, which deducts its stock at its fulfilment
  // location: never book a courier for units that location doesn't hold.
  try {
    await assertOrderStockCoverable(db, orderId);
  } catch (error) {
    if (error instanceof InventoryLocationShortfallError) return { success: false, code: "stock_short", message: error.message };
    throw error;
  }

  const [{ itemCount, itemDescription, weightGrams, origin }, earlier] = await Promise.all([
    readParcel(db, orderId, courier.customs ? parcelOriginSql(order.fulfillmentLocationId) : undefined),
    db.select({ id: deliveryShipments.id }).from(deliveryShipments).where(eq(deliveryShipments.orderId, orderId)),
  ]);
  const declared = courier.customs && origin && recipient.countryCode && recipient.countryCode !== origin.country
    ? await readParcelCustoms(db, { label: courier.label, customs: courier.customs }, order, origin)
    : null;
  if (declared && "refusal" in declared) return { success: false, code: "courier_customs", message: declared.refusal };

  // The local shipment id is the booking's idempotency key: a retry after a
  // lost answer names the same booking.
  const shipmentId = internalOptions?.shipmentId ?? nanoid();
  const reference = courierReference(order.id, shipmentId, earlier.length === 0);

  // Provider money and contents are order authority, never browser/provider-
  // form authority. Keep only genuine merchant choices from the caller and
  // overwrite every commerce fact with the fresh saved order projection.
  const input: CourierShipmentInput = {
    idempotencyKey: shipmentId,
    orderId: reference,
    orderNumber: order.orderNumber,
    recipient,
    // The rider collects what is due only where the store can record it as cash:
    // never on an invoice, nor on an order paid online (its buyer may hold a payment link).
    codAmountMinor: !order.paymentTermsDays && takesCashAtDoor(order) ? cashForDueMinor(orderDueMinor(order), order.currencyCode) : 0,
    currency: order.currencyCode,
    decimalPlaces: order.currencyDecimalPlaces,
    note: options?.note || order.notes || null,
    itemCount: itemCount > 0 ? itemCount : null,
    itemDescription: itemDescription || null,
    parcel: { weightGrams: options?.itemWeight === undefined ? weightGrams : Math.round(options.itemWeight * 1000), dimensionsCm: null },
    service: chosenService(order.shippingRate, courier.id),
    options: bookingOptions,
    ...(declared ? { customs: declared.customs } : {}),
  };

  // 1. Insert a "creating" placeholder shipment FIRST
  await writeOrderRow(db, orderId, db.insert(deliveryShipments).values({
    id: shipmentId,
    orderId,
    providerId,
    providerType: provider.type,
    // The courier's name as staff and buyers read it ("Pathao"), whatever the row's type id.
    courierName: courier.label,
    status: "creating",
    rawStatus: "creating",
    metadata: JSON.stringify({ initiatedAt: new Date().toISOString(), merchantOrderId: reference }),
    createdAt: sql`unixepoch()`,
    updatedAt: sql`unixepoch()`,
  }));

  let shipmentResult: ShipmentResult;
  let booked: CourierShipment | null = null;
  try {
    booked = await courier.createShipment(input, courierCall(settings, db));
    shipmentResult = {
      success: true,
      message: `${courier.label} shipment created.`,
      data: {
        externalId: booked.externalId,
        // A booking without its own tracking id is tracked by its booking id.
        trackingId: booked.trackingId ?? booked.externalId,
        status: booked.status,
        metadata: booked.details ?? {},
      },
    };
  } catch (error) {
    // Only a certain refusal proves nothing was booked; anything else may
    // have reached the courier and is kept for reconciliation.
    const failure = providerErrorOf(error);
    shipmentResult = failure && !failure.uncertain
      ? { success: false, code: ({ declined: "courier_refused", retryable: "courier_busy", misconfigured: "courier_not_ready" } as const)[failure.category], message: failure.message }
      : {
        success: false,
        reconciliationRequired: true,
        code: "courier_no_answer",
        message: failure?.message
          ?? "Shipment outcome is unknown. Check the courier account for confirmation before another shipment is created.",
      };
  }

  if (shipmentResult.reconciliationRequired) {
    try {
      await markShipmentReconciliationRequired(db, shipmentId, PROVIDER_OUTCOME_UNKNOWN);
    } catch {
      // The durable creating placeholder still fences retries if this write fails.
    }
    return { ...shipmentResult, shipmentId };
  }

  if (booked && shipmentResult.data) {
    const { trackingId } = shipmentResult.data;
    const trackingUrl = trackingId && courier.trackingUrl ? courier.trackingUrl(trackingId) : null;
    const { labelUrl, paper } = readLabel(courier, booked.label);
    return {
      ...shipmentResult,
      shipmentId,
      ...(paper ? { paper } : {}),
      booking: {
        status: booked.status,
        rawStatus: booked.rawStatus || booked.status,
        metadata: JSON.stringify(booked.details ?? {}),
        externalId: booked.externalId,
        trackingId,
        ...(trackingUrl ? { trackingUrl } : {}),
        ...(booked.chargeMinor === null ? {} : { courierChargeMinor: booked.chargeMinor }),
        ...(labelUrl ? { labelUrl } : {}),
      },
    };
  }

  try {
    // A certain refusal: the courier booked nothing.
    const [rejected] = await writeOrderRows(db, orderId, [shipmentMove(db, ShipmentStatus.FAILED, "courier", eq(deliveryShipments.id, shipmentId), {
      rawStatus: "provider_rejected",
      metadata: JSON.stringify({ error: shipmentResult.message }),
    }).returning({ id: deliveryShipments.id })]) as [Array<{ id: string }>];
    // The sweep held the row for staff meanwhile: it keeps waiting for them, and the caller hears so.
    if (rejected.length === 0) return { ...shipmentResult, shipmentId, reconciliationRequired: true };
    return { ...shipmentResult, shipmentId };
  } catch {
    return {
      success: false,
      shipmentId,
      reconciliationRequired: true,
      code: "courier_check",
      message: "Shipment rejection could not be saved. Local shipment reconciliation is required before retrying.",
    };
  }
}

/** Shipment columns plus the order currency decimals that convert its amount, and the parcel's papers. */
function shipmentViewColumns() {
  return {
    ...getTableColumns(deliveryShipments),
    currencyDecimalPlaces: orders.currencyDecimalPlaces,
    documents: shipmentDocumentsSql(),
  };
}

type ShipmentViewRow = typeof deliveryShipments.$inferSelect & { currencyDecimalPlaces: number; documents: string };

/** A shipment in the decimal HTTP contract. Its label is one link, whether the courier hosts it or the store keeps the PDF. */
function presentShipment<T extends ShipmentViewRow>(
  { shipmentAmountMinor, courierChargeMinor, currencyDecimalPlaces, documents: papers, ...shipment }: T,
) {
  const documents = presentShipmentDocuments(shipment, papers);
  return {
    ...shipment,
    labelUrl: shipment.labelUrl ?? documents.find(({ kind }) => kind === "label")?.url ?? null,
    documents,
    courierCharge: courierChargeMinor === null ? null : fromMinor(courierChargeMinor, currencyDecimalPlaces),
    shipmentAmount: shipmentAmountMinor === null ? null : fromMinor(shipmentAmountMinor, currencyDecimalPlaces),
  };
}

export type ShipmentView = ReturnType<typeof presentShipment<ShipmentViewRow>>;

/**
 * Get shipment by ID
 */
export async function getShipment(db: Database, id: string): Promise<ShipmentView | undefined> {
  const [shipment] = await db
    .select(shipmentViewColumns())
    .from(deliveryShipments)
    .innerJoin(orders, eq(orders.id, deliveryShipments.orderId))
    .where(eq(deliveryShipments.id, id));

  return shipment ? presentShipment(shipment) : undefined;
}

/**
 * Get latest shipment for an order
 */
export async function getLatestShipment(db: Database, orderId: string): Promise<ShipmentView | undefined> {
  const [shipment] = await db
    .select(shipmentViewColumns())
    .from(deliveryShipments)
    .innerJoin(orders, eq(orders.id, deliveryShipments.orderId))
    .where(eq(deliveryShipments.orderId, orderId))
    .orderBy(desc(deliveryShipments.createdAt), desc(deliveryShipments.id))
    .limit(1);

  return shipment ? presentShipment(shipment) : undefined;
}

/**
 * Get all shipments for an order
 */
export async function getShipments(db: Database, orderId: string) {
  const rows = await db
    .select({
      ...shipmentViewColumns(),
      providerName: deliveryProviders.name,
    })
    .from(deliveryShipments)
    .innerJoin(orders, eq(orders.id, deliveryShipments.orderId))
    .leftJoin(
      deliveryProviders,
      eq(deliveryShipments.providerId, deliveryProviders.id),
    )
    .where(eq(deliveryShipments.orderId, orderId))
    .orderBy(desc(deliveryShipments.createdAt), desc(deliveryShipments.id))
    .limit(ORDER_SHIPMENT_LIST_LIMIT);
  return rows.map(presentShipment);
}

/** What a parcel's courier says of it now; throws when it cannot be asked or does not answer. */
export async function trackParcel(db: Database, provider: CourierRow, externalId: string, encryptionKey?: string, couriers?: CourierProvidersSource) {
  const { courier, settings } = await requireCourierSettings(provider, encryptionKey, couriers);
  const tracking = await courier.trackShipment({ externalId }, courierCall(settings, db));
  return { status: tracking.status, rawStatus: tracking.rawStatus, details: tracking.details ?? {} };
}

/**
 * Check and update shipment status
 */
export async function checkShipmentStatus(
  db: Database,
  shipmentId: string,
  encryptionKey?: string,
  couriers?: CourierProvidersSource,
) {
  // Get shipment
  const [shipment] = await db
    .select()
    .from(deliveryShipments)
    .where(eq(deliveryShipments.id, shipmentId));

  if (!shipment) {
    throw new NotFoundError(`Shipment with ID ${shipmentId} not found`);
  }
  await assertNoRefundLocksOrder(db, shipment.orderId);
  await assertNoActivePaymentSessionAttempt(db, shipment.orderId);

  const orderClaim = await db
    .select({
      shipmentClaimId: orders.shipmentClaimId,
      shipmentClaimExpiresAt: orders.shipmentClaimExpiresAt,
      // The claim's own attempt row: an expired claim with none (or a failed one) does not lock.
      shipmentClaimShipmentStatus: shipmentClaimShipmentStatusSql(),
    })
    .from(orders)
    .where(eq(orders.id, shipment.orderId))
    .get();
  if (orderClaim) assertNoActiveShipmentClaim(orderClaim);
  // A reconciliation waits for staff, as a courier push does: only its own
  // commands move the shipment on (they re-check the courier themselves).
  // A shipment held for a courier's report may be refreshed: what the courier
  // says now is kept with the hold, so staff decide on its latest word.
  if (shipment.status === ShipmentStatus.RECONCILE_REQUIRED && shipment.rawStatus !== COURIER_REPORT_HELD) {
    throw new ConflictError("This shipment waits for staff to reconcile it. Use Reconcile on its order; a refresh changes nothing until then.");
  }

  // Get provider
  if (!shipment.providerId) {
    throw new ValidationError(`Shipment ${shipmentId} has no provider (manual shipment)`);
  }
  const provider = await getDeliveryProvider(db, shipment.providerId);
  if (!provider) {
    throw new NotFoundError(`Provider with ID ${shipment.providerId} not found`);
  }
  if (provider.isActive !== true) {
    throw new ValidationError(`Provider with ID ${shipment.providerId} is not active`);
  }

  if (!shipment.externalId) {
    throw new ValidationError(`Shipment ${shipmentId} has no external ID (not yet submitted to provider)`);
  }

  try {
    let statusResult: { status: CourierShipmentStatus; rawStatus: string; metadata: Record<string, unknown> };
    let answered = true;
    try {
      const { status, rawStatus, details } = await trackParcel(db, provider, shipment.externalId, encryptionKey, couriers);
      statusResult = { status, rawStatus, metadata: details };
    } catch (error: unknown) {
      const failure = providerErrorOf(error);
      if (!failure) throw error;
      // The courier could not answer: an open shipment says so until the next check.
      statusResult = { status: ShipmentStatus.UNKNOWN, rawStatus: "error", metadata: { error: failure.message } };
      answered = false;
    }

    let stored: { status: string; rawStatus: string } = statusResult;
    if (answered) {
      // The courier's answer is its report, applied as a push is: a settled
      // parcel takes only a correction, and any other report holds it for
      // staff with the report; a shipment held meanwhile keeps waiting.
      await applyCourierReport(db, shipmentId, {
        status: statusResult.status,
        rawStatus: statusResult.rawStatus,
        details: statusResult.metadata,
        only: parcelUnchanged(shipment),
      });
      stored = await storedStatus(db, shipmentId);
    } else {
      // No answer is no report: an open shipment reads `unknown`, a settled or held one keeps its last word.
      const [written] = await writeOrderRows(db, shipment.orderId, [shipmentMove(db, ShipmentStatus.UNKNOWN, "courier", and(eq(deliveryShipments.id, shipmentId), parcelUnchanged(shipment)), {
        rawStatus: statusResult.rawStatus,
        metadata: mergeShipmentMetadata(shipment.metadata, statusResult.metadata),
      }).returning({ id: deliveryShipments.id })]) as [Array<{ id: string }>];
      if (written.length === 0) stored = await storedStatus(db, shipmentId);
    }

    return {
      shipmentId,
      externalId: shipment.externalId,
      trackingId: shipment.trackingId,
      orderId: shipment.orderId,
      status: stored.status,
      rawStatus: stored.rawStatus,
      metadata: statusResult.metadata,
    };
  } catch (error: unknown) {
    console.error(
      `Error checking shipment status: ${error instanceof Error ? error.message : String(error)}`,
    );
    throw new ServiceUnavailableError(
      `Failed to check shipment status: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function storedStatus(db: Database, shipmentId: string): Promise<{ status: string; rawStatus: string }> {
  const [kept] = await db
    .select({ status: deliveryShipments.status, rawStatus: deliveryShipments.rawStatus })
    .from(deliveryShipments)
    .where(eq(deliveryShipments.id, shipmentId));
  if (!kept) throw new NotFoundError(`Shipment with ID ${shipmentId} not found`);
  return { status: kept.status, rawStatus: kept.rawStatus ?? kept.status };
}

/**
 * Delete a shipment
 */
const DELIVERY_PROVIDER_IN_RECOVERY = "DELIVERY_PROVIDER_IN_RECOVERY";

/**
 * Deletes a delivery provider unless one of its shipments is still being
 * booked, waits for reconciliation or holds its order's claim: resolving
 * those needs the provider (its lookup, its courier), and without it the
 * order would stay locked. Checked in the delete's own batch.
 */
export async function deleteDeliveryProvider(db: Database, id: string): Promise<void> {
  const inRecovery = sql`EXISTS (
    SELECT 1 FROM ${deliveryShipments}
    WHERE ${deliveryShipments.providerId} = ${id}
      AND (${deliveryShipments.status} IN (${ShipmentStatus.CREATING}, ${ShipmentStatus.RECONCILE_REQUIRED})
        OR EXISTS (SELECT 1 FROM ${orders} WHERE ${orders.shipmentClaimId} = ${deliveryShipments.id}))
  )`;
  try {
    await safeBatch(db, [
      buildBatchGuard(db, sql`NOT ${inRecovery}`, DELIVERY_PROVIDER_IN_RECOVERY),
      db.delete(deliveryProviders).where(eq(deliveryProviders.id, id)),
    ] as never);
  } catch (error) {
    if (isBatchGuardError(error, DELIVERY_PROVIDER_IN_RECOVERY)) {
      throw new ConflictError("A shipment of this provider is still being booked or reconciled. Resolve it on its order before deleting the provider.");
    }
    throw error;
  }
}

/** `files`: the store's private files, for a paper the shipment keeps there. */
export async function deleteShipmentRecord(db: Database, id: string, files?: R2Bucket) {
  const shipment = await db
    .select({
      id: deliveryShipments.id,
      orderId: deliveryShipments.orderId,
      status: deliveryShipments.status,
      externalId: deliveryShipments.externalId,
    })
    .from(deliveryShipments)
    .where(eq(deliveryShipments.id, id))
    .get();
  if (!shipment) return true;

  await assertNoRefundLocksOrder(db, shipment.orderId);
  await assertNoActivePaymentSessionAttempt(db, shipment.orderId);

  if (shipment?.status === ShipmentStatus.CREATING) {
    throw new ValidationError("Cannot delete a shipment while provider creation is in progress");
  }
  if (shipment.status === ShipmentStatus.RECONCILE_REQUIRED) {
    throw new ConflictError("Cannot delete a shipment that requires reconciliation");
  }
  // One the courier took and then gave up: it may still turn up, and what the courier charged for it stays on the order.
  if (shipment.status === ShipmentStatus.FAILED && shipment.externalId) {
    throw new ConflictError("The courier took this parcel, so it stays on the order: the courier may still find it, and its charge is part of what the order cost.", { reason: "courier_took_parcel" });
  }
  const orderClaim = await db
    .select({
      shipmentClaimId: orders.shipmentClaimId,
      shipmentClaimExpiresAt: orders.shipmentClaimExpiresAt,
    })
    .from(orders)
    .where(eq(orders.id, shipment.orderId))
    .get();

  if (orderClaim) {
    // A running lease is a booking in flight; an expired claim on this
    // shipment is settled by its own status below.
    if (isShipmentClaimLeaseLive(orderClaim)) {
      throw new ConflictError("Cannot delete a shipment while order shipment creation is in progress");
    }

    if (orderClaim.shipmentClaimId === shipment.id) {
      if (shipment.status !== ShipmentStatus.FAILED) {
        throw new ConflictError("Cannot delete a shipment linked to an unresolved expired shipment claim");
      }

      await safeBatch(db, [
        db
          .update(orders)
          .set({
            shipmentClaimId: null,
            shipmentClaimExpiresAt: null,
            updatedAt: sql`unixepoch()`,
          })
          .where(and(eq(orders.id, shipment.orderId), eq(orders.shipmentClaimId, shipment.id))),
        requeueShipmentClaimParkedPaymentEvents(db, shipment.orderId),
      ]);
    }
  }

  // A cancelled one the courier did book: its order ID stays used, and it may yet be picked up.
  if (shipment.status !== ShipmentStatus.FAILED) {
    throw new ConflictError(
      "Only a booking the courier refused can be deleted. Active and fulfilled shipment history must be preserved.",
    );
  }

  await deleteShipmentDocuments(db, files, id);
  await writeOrderRow(db, shipment.orderId, db.delete(deliveryShipments).where(and(eq(deliveryShipments.id, id), eq(deliveryShipments.status, ShipmentStatus.FAILED), isNull(deliveryShipments.externalId))));

  return true;
}

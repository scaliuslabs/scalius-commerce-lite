import { validateAndFormatPhone } from "@scalius/shared/customer-utils";
import { fromMinor } from "@scalius/shared/money";
import { MAX_LINE_QUANTITY, MAX_ORDER_LINES } from "@scalius/shared/order-limits";
import { isOnlinePaymentMethod } from "../../payments";

const MAX_TEXT_LENGTH = 500;
const MAX_NOTES_LENGTH = 1_000;
const MAX_OPTIONS_PER_ITEM = 10;
const MAX_SNAPSHOT_BYTES = 128 * 1024;

type UnknownRecord = Record<string, unknown>;

export interface AbandonedCheckoutSnapshotInput {
    checkoutId: string;
    customerPhone?: string;
    checkoutData: UnknownRecord;
}

export interface NormalizedAbandonedCheckoutSnapshot {
    checkoutId: string;
    customerPhone: string | null;
    checkoutData: UnknownRecord;
    checkoutDataString: string;
}

export interface AbandonedCheckoutAgentSummary {
    kind: "cart" | "stale_hosted_payment_order" | "unknown";
    stage: "session_created" | "cart_started" | "info_captured" | "archived_hosted_payment" | "unreadable";
    itemCount: number;
    total: number;
    /** What `total` is in; null when an older snapshot did not say (the store's). */
    currencyCode: string | null;
    hasCustomerContact: boolean;
    orderId: string | null;
    /** An online payment gateway id. */
    paymentMethod: string | null;
    paymentStatus: "unpaid" | "failed" | null;
}

function asRecord(value: unknown): UnknownRecord | null {
    return value && typeof value === "object" && !Array.isArray(value)
        ? value as UnknownRecord
        : null;
}

function finiteMoney(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) && value >= 0
        ? Math.min(1_000_000_000_000, value)
        : null;
}

/** Compact agent list projection. Buyer identity and raw checkout JSON stay out. */
export function projectAbandonedCheckoutAgentSummary(
    checkoutData: string,
    storedPhone: string | null | undefined,
): AbandonedCheckoutAgentSummary {
    const hasStoredPhone = normalizeOptionalPhone(storedPhone) !== undefined;
    try {
        const data = asRecord(JSON.parse(checkoutData));
        if (!data) throw new Error("Checkout data is not an object");

        const paymentMethod = isOnlinePaymentMethod(data.paymentMethod) ? data.paymentMethod : null;
        const paymentStatus = data.paymentStatus === "unpaid" || data.paymentStatus === "failed"
            ? data.paymentStatus
            : null;
        const orderId = cleanText(data.id, 160) ?? null;
        if (orderId && paymentMethod && paymentStatus) {
            return {
                kind: "stale_hosted_payment_order",
                stage: "archived_hosted_payment",
                itemCount: 0,
                // The archived order row: minor units of its own currency.
                total: typeof data.totalAmountMinor === "number" && typeof data.currencyDecimalPlaces === "number"
                    ? finiteMoney(fromMinor(data.totalAmountMinor, data.currencyDecimalPlaces)) ?? 0
                    : 0,
                currencyCode: cleanText(data.currencyCode, 3) ?? null,
                hasCustomerContact: hasStoredPhone || Boolean(
                    normalizeOptionalPhone(data.customerPhone) || cleanText(data.customerEmail, 320),
                ),
                orderId,
                paymentMethod,
                paymentStatus,
            };
        }

        const cart = asRecord(data.cart);
        const itemCount = Array.isArray(cart?.items)
            ? Math.min(MAX_ORDER_LINES, cart.items.length)
            : 0;
        const hasCustomerContact = hasStoredPhone || Boolean(
            normalizeOptionalPhone(data.customerPhone)
            || cleanText(data.customerEmail, 320)
            || cleanText(data.customerName, 160)
            || cleanText(data.shippingAddress, MAX_TEXT_LENGTH),
        );
        return {
            kind: "cart",
            stage: hasCustomerContact
                ? "info_captured"
                : itemCount > 0
                    ? "cart_started"
                    : "session_created",
            itemCount,
            total: finiteMoney(cart?.totalAmount) ?? 0,
            currencyCode: cleanText(data.currency, 3) ?? null,
            hasCustomerContact,
            orderId: null,
            paymentMethod: null,
            paymentStatus: null,
        };
    } catch {
        return {
            kind: "unknown",
            stage: "unreadable",
            itemCount: 0,
            total: 0,
            currencyCode: null,
            hasCustomerContact: hasStoredPhone,
            orderId: null,
            paymentMethod: null,
            paymentStatus: null,
        };
    }
}

function cleanText(value: unknown, maxLength = MAX_TEXT_LENGTH): string | undefined {
    if (typeof value !== "string") return undefined;
    const normalized = value.trim().slice(0, maxLength);
    return normalized || undefined;
}

function normalizeOptionalPhone(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const normalized = value.trim();
    if (!normalized || normalized.length > 32) return undefined;

    try {
        return validateAndFormatPhone(normalized);
    } catch {
        return undefined;
    }
}

function cleanMoney(value: unknown): number | undefined {
    if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
    return Math.min(1_000_000_000_000, Math.max(0, value));
}

function cleanQuantity(value: unknown): number | undefined {
    if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
    const normalized = Math.floor(value);
    return normalized > 0 && normalized <= MAX_LINE_QUANTITY ? normalized : undefined;
}

function compact<T extends UnknownRecord>(value: T): T {
    return Object.fromEntries(
        Object.entries(value).filter(([, field]) => field !== undefined),
    ) as T;
}

function normalizeOptions(value: unknown): UnknownRecord[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const options = value
        .slice(0, MAX_OPTIONS_PER_ITEM)
        .map((candidate) => {
            const option = asRecord(candidate);
            if (!option) return null;
            const name = cleanText(option.name, 100);
            const optionValue = cleanText(option.value, 200);
            return name && optionValue ? { name, value: optionValue } : null;
        })
        .filter((option): option is { name: string; value: string } => option !== null);
    return options.length > 0 ? options : undefined;
}

function normalizeCartItems(value: unknown): UnknownRecord[] {
    if (!Array.isArray(value)) return [];

    const normalized: UnknownRecord[] = [];
    for (const candidate of value.slice(0, MAX_ORDER_LINES)) {
        const item = asRecord(candidate);
        if (!item) continue;
        const id = cleanText(item.id, 160);
        const name = cleanText(item.name, 200);
        const quantity = cleanQuantity(item.quantity);
        const price = cleanMoney(item.price);
        if (!id || !name || quantity === undefined || price === undefined) continue;

        normalized.push(compact({
            id,
            variantId: cleanText(item.variantId, 160),
            slug: cleanText(item.slug, 200),
            name,
            quantity,
            price,
            imageMediaId: cleanText(item.imageMediaId, 160),
            options: normalizeOptions(item.options),
            freeDelivery: typeof item.freeDelivery === "boolean" ? item.freeDelivery : undefined,
        }));
    }
    return normalized;
}

function normalizeDiscount(value: unknown): UnknownRecord | null {
    const discount = asRecord(value);
    if (!discount) return null;

    const normalized = compact({
        code: cleanText(discount.code, 100),
        type: cleanText(discount.type, 100),
        valueType: cleanText(discount.valueType, 100),
        discountValue: cleanMoney(discount.discountValue),
        discountAmount: cleanMoney(discount.discountAmount),
    });
    return Object.keys(normalized).length > 0 ? normalized : null;
}

function normalizeCheckoutData(value: UnknownRecord): UnknownRecord {
    const cart = asRecord(value.cart);
    const shipping = asRecord(value.shipping);
    const items = normalizeCartItems(cart?.items);

    return compact({
        customerName: cleanText(value.customerName, 160),
        customerPhone: normalizeOptionalPhone(value.customerPhone),
        customerEmail: cleanText(value.customerEmail, 320),
        shippingCountryCode: cleanText(value.shippingCountryCode, 2)?.toUpperCase(),
        shippingAddress: cleanText(value.shippingAddress, MAX_TEXT_LENGTH),
        shippingAddressLine2: cleanText(value.shippingAddressLine2, 200),
        shippingDependentLocality: cleanText(value.shippingDependentLocality, 120),
        shippingLocality: cleanText(value.shippingLocality, 120),
        shippingAdminArea: cleanText(value.shippingAdminArea, 120),
        shippingPostalCode: cleanText(value.shippingPostalCode, 20),
        notes: cleanText(value.notes, MAX_NOTES_LENGTH),
        city: cleanText(value.city, 160),
        zone: cleanText(value.zone, 160),
        area: cleanText(value.area, 160),
        cityName: cleanText(value.cityName, 160),
        zoneName: cleanText(value.zoneName, 160),
        areaName: cleanText(value.areaName, 160),
        // The page the buyer shopped on: its currency (the cart's prices are
        // in it), market presence and language, for a recovery message.
        currency: typeof value.currency === "string" && /^[A-Z]{3}$/.test(value.currency) ? value.currency : undefined,
        presence: typeof value.presence === "string" && /^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2}$/.test(value.presence) ? value.presence : undefined,
        language: typeof value.language === "string" && /^[a-z]{2,3}$/.test(value.language) ? value.language : undefined,
        // The checkout's consent box as the form posts it (`marketingConsent_<channel>`
        // = the label's language): what the buyer ticked, applied when it changes.
        marketingConsent: abandonedCheckoutConsentBox(value),
        cart: {
            items,
            totalAmount: cleanMoney(cart?.totalAmount)
                ?? items.reduce((total, item) => total + Number(item.price) * Number(item.quantity), 0),
            discount: normalizeDiscount(cart?.discount),
        },
        shipping: shipping
            ? compact({
                id: cleanText(shipping.id, 160),
                fee: cleanMoney(shipping.fee),
            })
            : undefined,
    });
}

const CONSENT_BOX_CHANNELS = ["email", "sms", "whatsapp"] as const;

/**
 * The consent box a checkout form or a stored snapshot carries: the ticked
 * channels (`marketingConsent_<channel>` set to the label's language, as the
 * order form posts it, or a snapshot's `marketingConsent`), or undefined.
 */
export function abandonedCheckoutConsentBox(value: UnknownRecord | null | undefined): { language: "en" | "bn"; channels: Array<(typeof CONSENT_BOX_CHANNELS)[number]> } | undefined {
    if (!value) return undefined;
    const stored = asRecord(value.marketingConsent);
    if (stored) {
        const channels = CONSENT_BOX_CHANNELS.filter((channel) => Array.isArray(stored.channels) && stored.channels.includes(channel));
        return channels.length ? { language: stored.language === "bn" ? "bn" : "en", channels } : undefined;
    }
    const answer = (channel: string) => value[`marketingConsent_${channel}`];
    const channels = CONSENT_BOX_CHANNELS.filter((channel) => answer(channel) === "en" || answer(channel) === "bn");
    return channels.length ? { language: answer(channels[0]!) === "bn" ? "bn" : "en", channels } : undefined;
}

export function normalizeAbandonedCheckoutSnapshot(
    input: AbandonedCheckoutSnapshotInput,
): NormalizedAbandonedCheckoutSnapshot {
    const checkoutId = input.checkoutId.trim();
    if (!/^chk_session_[A-Za-z0-9_-]{16,64}$/.test(checkoutId)) {
        throw new Error("Invalid checkout session identifier");
    }

    const checkoutData = normalizeCheckoutData(input.checkoutData);
    const checkoutDataString = JSON.stringify(checkoutData);
    if (new TextEncoder().encode(checkoutDataString).byteLength > MAX_SNAPSHOT_BYTES) {
        throw new Error("Checkout snapshot is too large");
    }

    return {
        checkoutId,
        customerPhone: normalizeOptionalPhone(input.customerPhone)
            ?? normalizeOptionalPhone(checkoutData.customerPhone)
            ?? null,
        checkoutData,
        checkoutDataString,
    };
}

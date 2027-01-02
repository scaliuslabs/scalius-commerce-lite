// Home's setup guide (Shopify's "Setup guide"): which of the store's first
// steps are done. Nothing is stored per step; each answer is read from the
// store's own data in one statement whose reads are bounded by what it
// counts (drafts, digital SKUs, sample records), never by the catalogue, so a
// step is checked only when it is true and unchecks if the data goes away. The steps that need the payment
// providers, the web address or the Bangladesh pack are answered by the API
// route, which holds those readers. Whether a staff member dismissed the
// guide is the staff-setup-guide document (modules/settings).
import { sql } from "drizzle-orm";
import {
    analytics,
    deliveryZoneLocations,
    deliveryZoneRegions,
    deliveryZones,
    notificationOutbox,
    orders,
    products,
    productVariants,
    shippingMethods,
    themeSettingsVersions,
} from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import type { MessageRowId } from "@scalius/shared/message-purposes";
import { PLACE_ADDRESS_COUNTRY } from "@scalius/shared/places";
import { qualifiedColumn } from "../../utils/qualified-column";
import { oldAppRatesSql, readOldAppRates, type OldAppRate } from "../markets";
import { heldFor, stoppedEmailRowSql } from "../notifications";
import { sampleProductCountSql, sampleProductSql } from "./sample-catalog.service";

export interface SetupGuideFacts {
    /**
     * A live product of the merchant's own: active, not in the trash, and not
     * a sample the merchant left as the sample import made it (store setup's
     * sample catalog; an edited sample is the merchant's). A draft is not for sale.
     */
    hasProducts: boolean;
    /** Unedited sample products outside the trash, counted up to {@link DRAFT_PRODUCT_COUNT_CAP} (read from the sample record, never the catalogue). */
    sampleProducts: number;
    /** Drafts outside the trash, counted up to {@link DRAFT_PRODUCT_COUNT_CAP}. */
    draftProducts: number;
    /** The newest draft, so the guide can open it when it is the only one. */
    newestDraftProductId: string | null;
    /** A live product a test buyer can add to the cart from the storefront (not a gift card, not a sample: samples are not for sale); the newest. */
    testOrderProductSlug: string | null;
    /** The theme was published from the editor at least once (a restore counts, the first seed does not). */
    themePublished: boolean;
    /**
     * A buyer can be reached: a live local pickup rate, or a live delivery
     * rate whose zone serves a country outside Bangladesh, or Bangladesh while
     * a buyer there can choose a City and Thana (an active thana under an
     * active city: the storefront's `physicalDeliveryOffered`).
     */
    shippingReady: boolean;
    /** A live delivery rate serves Bangladesh, but no thana can be chosen: load Bangladesh's places. */
    shippingNeedsPlaces: boolean;
    /** An order placed through the storefront's checkout (the online store channel). */
    hasOrders: boolean;
    /**
     * Active products a buyer can pay for only online: gift cards, and
     * products whose every live SKU is digital (nothing is handed over, so
     * cash on delivery never fits). Counted up to {@link ONLINE_PAID_PRODUCT_COUNT_CAP}.
     */
    onlinePaidProducts: number;
    /** The merchant's own running code that waits for marketing consent, because nobody said what it is for (`scriptNeedsConsentType`). */
    waitingScripts: number;
    /** A customer's message waits for email to work. */
    customerEmailsWait: boolean;
    /** Whose email does not go out: a sender refused it, or an app sends marketing and nobody is chosen for it. */
    emailStopped: MessageRowId | null;
    /** Markets whose app has given no new exchange rate for half a day or more. */
    oldAppRates: OldAppRate[];
}

/** Home says "1,000+": the count stops there so the statement stays bounded. */
export const ONLINE_PAID_PRODUCT_COUNT_CAP = 1000;
/** Drafts are counted up to here, for the same reason. */
export const DRAFT_PRODUCT_COUNT_CAP = 1000;

/** A rate's zone serves Bangladesh: whole (a `BD` region) or through its delivery areas. */
const servesBangladesh = sql`(
    EXISTS (SELECT 1 FROM ${deliveryZoneRegions} WHERE ${deliveryZoneRegions.zoneId} = ${qualifiedColumn(shippingMethods.zoneId)}
      AND ${deliveryZoneRegions.countryCode} = ${PLACE_ADDRESS_COUNTRY})
    OR EXISTS (SELECT 1 FROM ${deliveryZoneLocations} WHERE ${deliveryZoneLocations.zoneId} = ${qualifiedColumn(shippingMethods.zoneId)})
)`;

/** A buyer in Bangladesh can choose an address: an active thana under an active city (checkout readiness's hierarchy). */
const bangladeshAddressable = sql`EXISTS (
    SELECT 1 FROM places AS setup_thana
    JOIN places AS setup_city ON setup_city.id = setup_thana.parent_id
    WHERE setup_thana.country_code = ${PLACE_ADDRESS_COUNTRY} AND setup_thana.level = 2
      AND setup_thana.is_active = 1 AND setup_thana.deleted_at IS NULL
      AND setup_city.level = 1 AND setup_city.is_active = 1 AND setup_city.deleted_at IS NULL
)`;

/** The setup facts the database answers, in one round trip. */
export async function getSetupGuideFacts(db: Database): Promise<SetupGuideFacts> {
    const row = await db
        .select({
            hasProducts: sql<number>`EXISTS (SELECT 1 FROM ${products} WHERE ${products.isActive} = 1 AND ${products.deletedAt} IS NULL
                AND NOT (${sampleProductSql()}))`,
            sampleProducts: sampleProductCountSql(DRAFT_PRODUCT_COUNT_CAP),
            draftProducts: sql<number>`(SELECT COUNT(*) FROM (
                SELECT 1 FROM ${products} WHERE ${products.isActive} = 0 AND ${products.deletedAt} IS NULL
                LIMIT ${DRAFT_PRODUCT_COUNT_CAP}
            ))`,
            // The newest by products_public_newest_idx alone: an id tie-break sorted every product
            // an import created in the same second before taking one.
            newestDraftProductId: sql<string | null>`(SELECT ${products.id} FROM ${products}
                WHERE ${products.isActive} = 0 AND ${products.deletedAt} IS NULL
                ORDER BY ${products.createdAt} DESC LIMIT 1)`,
            testOrderProductSlug: sql<string | null>`(SELECT ${products.slug} FROM ${products}
                WHERE ${products.isActive} = 1 AND ${products.deletedAt} IS NULL AND ${products.isGiftCard} = 0
                  AND NOT (${sampleProductSql()})
                ORDER BY ${products.createdAt} DESC LIMIT 1)`,
            themePublished: sql<number>`EXISTS (SELECT 1 FROM ${themeSettingsVersions} WHERE ${themeSettingsVersions.source} IN ('publish', 'rollback'))`,
            shippingReady: sql<number>`EXISTS (
                SELECT 1 FROM ${shippingMethods}
                WHERE ${shippingMethods.isActive} = 1 AND ${shippingMethods.deletedAt} IS NULL
                  AND (${shippingMethods.kind} = 'pickup' OR (
                    ${shippingMethods.zoneId} IS NOT NULL
                    AND EXISTS (SELECT 1 FROM ${deliveryZones} WHERE ${deliveryZones.id} = ${qualifiedColumn(shippingMethods.zoneId)})
                    AND (
                      EXISTS (SELECT 1 FROM ${deliveryZoneRegions} WHERE ${deliveryZoneRegions.zoneId} = ${qualifiedColumn(shippingMethods.zoneId)}
                        AND ${deliveryZoneRegions.countryCode} <> ${PLACE_ADDRESS_COUNTRY})
                      OR (${servesBangladesh} AND ${bangladeshAddressable})
                    )
                  ))
            )`,
            shippingNeedsPlaces: sql<number>`(NOT ${bangladeshAddressable}) AND EXISTS (
                SELECT 1 FROM ${shippingMethods}
                WHERE ${shippingMethods.isActive} = 1 AND ${shippingMethods.deletedAt} IS NULL
                  AND ${shippingMethods.kind} = 'delivery' AND ${shippingMethods.zoneId} IS NOT NULL
                  AND ${servesBangladesh}
            )`,
            hasOrders: sql<number>`EXISTS (SELECT 1 FROM ${orders} WHERE ${orders.channel} = 'online_store')`,
            // Read from the live digital SKUs (their partial index), never the whole catalogue:
            // a gift card's SKUs are always digital (the product rules guard), so it is among them.
            // CROSS JOIN keeps that order (SQLite never reorders it).
            onlinePaidProducts: sql<number>`(SELECT COUNT(*) FROM (
                SELECT DISTINCT digital_sku.product_id FROM ${productVariants} AS digital_sku
                CROSS JOIN ${products} AS online_paid
                WHERE digital_sku.fulfillment_kind = 'digital' AND digital_sku.deleted_at IS NULL
                  AND online_paid.id = digital_sku.product_id
                  AND online_paid.deleted_at IS NULL AND online_paid.is_active = 1
                  AND (
                    online_paid.is_gift_card = 1
                    OR NOT EXISTS (
                      SELECT 1 FROM ${productVariants} AS handed_sku
                      WHERE handed_sku.product_id = online_paid.id
                        AND handed_sku.deleted_at IS NULL AND handed_sku.fulfillment_kind <> 'digital'
                    )
                  )
                LIMIT ${ONLINE_PAID_PRODUCT_COUNT_CAP}
            ))`,
            waitingScripts: sql<number>`(SELECT COUNT(*) FROM ${analytics} WHERE ${analytics.type} = 'custom'
                AND ${analytics.consentType} IS NULL AND ${analytics.isActive} = 1 AND ${analytics.deletedAt} IS NULL)`,
            // One range of the outbox's due index, empty while nothing waits.
            customerEmailsWait: sql<number>`EXISTS (SELECT 1 FROM ${notificationOutbox} WHERE ${heldFor("email")} AND ${notificationOutbox.audience} = 'customer')`,
            emailStopped: stoppedEmailRowSql(),
            oldAppRates: oldAppRatesSql(),
        })
        .from(sql`(SELECT 1 AS one) AS setup_guide_state`)
        .get();
    return {
        hasProducts: Boolean(Number(row?.hasProducts ?? 0)),
        sampleProducts: Number(row?.sampleProducts ?? 0),
        draftProducts: Number(row?.draftProducts ?? 0),
        newestDraftProductId: row?.newestDraftProductId ?? null,
        testOrderProductSlug: row?.testOrderProductSlug ?? null,
        themePublished: Boolean(Number(row?.themePublished ?? 0)),
        shippingReady: Boolean(Number(row?.shippingReady ?? 0)),
        shippingNeedsPlaces: Boolean(Number(row?.shippingNeedsPlaces ?? 0)),
        hasOrders: Boolean(Number(row?.hasOrders ?? 0)),
        onlinePaidProducts: Number(row?.onlinePaidProducts ?? 0),
        waitingScripts: Number(row?.waitingScripts ?? 0),
        customerEmailsWait: Boolean(Number(row?.customerEmailsWait ?? 0)),
        emailStopped: row?.emailStopped ?? null,
        oldAppRates: readOldAppRates(row?.oldAppRates),
    };
}

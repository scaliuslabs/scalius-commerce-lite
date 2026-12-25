import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

/**
 * Cart-validation readiness column for a digital variant (design §3.1): 1 when
 * the variant has something ready to deliver, a ready file (the product-wide
 * ones or its own) or a ready licence-key pool, and none of its ready pools is
 * empty; else 0 (fulfilment_unavailable). A key pool is also the variant's
 * tracked stock, so reservations keep demand within the keys left. A gift card
 * needs neither: its code is made when it is issued, so it is always 1.
 * A correlated expression inside the existing variant read: no round trip.
 * Driven by `digital_assets_product_status_idx` and `digital_licence_keys_pool_idx`.
 */
export function digitalDeliverableSql(variantId: SQLWrapper): SQL {
    // The worst of its ready files (1) and pools (1 with a key left, else 0); nothing ready is 0.
    return sql`COALESCE((
        SELECT MIN(CASE WHEN dga.kind = 'file' OR EXISTS (
            SELECT 1 FROM digital_licence_keys dlk WHERE dlk.asset_id = dga.id AND dlk.status = 'available'
        ) THEN 1 ELSE 0 END)
        FROM digital_assets dga
        WHERE dga.product_id = (SELECT dpv.product_id FROM product_variants dpv WHERE dpv.id = ${variantId})
          AND dga.status = 'ready'
          AND (dga.variant_id = ${variantId} OR (dga.variant_id IS NULL AND dga.kind = 'file'))
    ), (
        SELECT CASE WHEN dgp.is_gift_card = 1 THEN 1 ELSE 0 END
        FROM product_variants dgv INNER JOIN products dgp ON dgp.id = dgv.product_id
        WHERE dgv.id = ${variantId}
    ), 0)`;
}

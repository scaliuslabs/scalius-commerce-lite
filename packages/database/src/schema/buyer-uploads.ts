// Uploads: every file a person hands to an app, stored privately in R2 under
// `private/buyer-uploads/<id>` and bound, for good, to that app and to what it
// was given for (`target`):
//
// - `line`, `attribute`: a buyer's answer to a `file` line input or checkout
//   attribute. The order commit attaches it to one order once; from then on it
//   lives a year after that order (order retention).
// - `admin`: a file staff gave one of the app's admin forms (`file-field`).
// - `page`: a file a proven person gave one of the app's own storefront pages
//   (`routes.public[].files`): `customer_id` is who was signed in, `order_id`
//   the order they proved. It is theirs alone and is never attached.
//
// The row comes before the object and leaves after it, so no object is ever
// without a row that finds it; `stored_at` says that the object is there, and
// until then nobody reads the upload. What no order holds ends at `expires_at`,
// one never stored after a quarter of an hour; the sweep deletes both. Customer
// erasure deletes a person's own pages' files and those of their orders.
//
// buyer_uploads_identity_guard refuses any change of what an upload is and any
// second attach; an attach names a line of the same order for a line input and
// none for an attribute. Once stored, its end only ever moves closer.
import { sql, type InferSelectModel } from "drizzle-orm";
import { check, index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { UNIX_NOW } from "./shared";

export const BUYER_UPLOAD_TARGETS = ["line", "attribute", "admin", "page"] as const;

export const buyerUploads = sqliteTable("buyer_uploads", {
    /** `bup_` + 24 random URL-safe characters: the buyer's handle on the upload. */
    id: text("id").primaryKey(),
    /** The app whose input it answers; only this app reads it back. */
    appId: text("app_id").notNull(),
    /** The input, `<app id>.<key>`, or the route whose form took it, `<app id>.<route>`. */
    fieldKey: text("field_key").notNull(),
    target: text("target", { enum: BUYER_UPLOAD_TARGETS }).notNull(),
    /** A line input's product (no foreign key: a trashed product keeps its orders' files). */
    productId: text("product_id"),
    /** `private/buyer-uploads/<id>`: never served publicly. */
    r2Key: text("r2_key").notNull(),
    /** Sniffed from the bytes. */
    mediaType: text("media_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    /** Display name, cleaned, with the sniffed type's extension. */
    filename: text("filename").notNull(),
    sha256: text("sha256").notNull(),
    /** A keyed hash of who uploads (a visitor's address, a staff member, a person on an app's page), for the caps. */
    uploaderKey: text("uploader_key").notNull(),
    /** The order that holds it, or that the person proved on an app's page. */
    orderId: text("order_id"),
    orderItemId: text("order_item_id"),
    /** When its object was stored; null while the bytes are on their way, or never came. */
    storedAt: integer("stored_at"),
    /** When the order took it; null for as long as none did. */
    attachedAt: integer("attached_at"),
    /** Who was signed in on the app's page. */
    customerId: text("customer_id"),
    /** Past it nobody reads an upload no order took. */
    expiresAt: integer("expires_at").notNull(),
    createdAt: integer("created_at").notNull().default(UNIX_NOW),
}, (table) => [
    index("buyer_uploads_orphan_idx").on(table.expiresAt).where(sql`${table.attachedAt} IS NULL`),
    index("buyer_uploads_uploader_idx").on(table.uploaderKey, table.expiresAt, table.sizeBytes).where(sql`${table.attachedAt} IS NULL`),
    index("buyer_uploads_page_idx").on(table.appId, table.expiresAt, table.sizeBytes, table.customerId).where(sql`${table.target} = 'page'`),
    index("buyer_uploads_customer_idx").on(table.customerId).where(sql`${table.customerId} IS NOT NULL`),
    index("buyer_uploads_order_idx").on(table.orderId, table.id).where(sql`${table.orderId} IS NOT NULL`),
    index("buyer_uploads_retention_idx").on(table.attachedAt).where(sql`${table.attachedAt} IS NOT NULL`),
    check("buyer_uploads_id_shape", sql`substr(${table.id}, 1, 4) = 'bup_' AND length(${table.id}) = 28`),
    check("buyer_uploads_app_shape", sql`length(${table.appId}) BETWEEN 3 AND 100 AND substr(${table.fieldKey}, 1, length(${table.appId}) + 1) = ${table.appId} || '.' AND length(${table.fieldKey}) <= 160`),
    check("buyer_uploads_target_check", sql`${table.target} IN ('line', 'attribute', 'admin', 'page')`),
    check("buyer_uploads_target_product", sql`(${table.target} = 'line' AND ${table.productId} IS NOT NULL) OR (${table.target} IN ('attribute', 'admin', 'page') AND ${table.productId} IS NULL)`),
    check("buyer_uploads_r2_key_private", sql`${table.r2Key} = 'private/buyer-uploads/' || ${table.id}`),
    check("buyer_uploads_media_type_check", sql`${table.mediaType} IN ('image/jpeg', 'image/png', 'image/webp', 'application/pdf', 'text/csv')`),
    check("buyer_uploads_size_bounds", sql`${table.sizeBytes} BETWEEN 1 AND 20971520`),
    check("buyer_uploads_filename_length", sql`length(${table.filename}) BETWEEN 1 AND 120`),
    check("buyer_uploads_sha256_shape", sql`length(${table.sha256}) = 64`),
    check("buyer_uploads_uploader_key_shape", sql`length(${table.uploaderKey}) = 64`),
    check("buyer_uploads_attach_shape", sql`(${table.attachedAt} IS NULL AND ${table.orderItemId} IS NULL AND (${table.orderId} IS NULL OR ${table.target} = 'page')) OR (${table.attachedAt} IS NOT NULL AND ${table.storedAt} IS NOT NULL AND ${table.orderId} IS NOT NULL AND ${table.target} IN ('line', 'attribute') AND (${table.target} = 'line') = (${table.orderItemId} IS NOT NULL))`),
    check("buyer_uploads_page_person", sql`(${table.target} = 'page' AND (${table.customerId} IS NOT NULL OR ${table.orderId} IS NOT NULL)) OR (${table.target} <> 'page' AND ${table.customerId} IS NULL)`),
]);

export type BuyerUpload = InferSelectModel<typeof buyerUploads>;

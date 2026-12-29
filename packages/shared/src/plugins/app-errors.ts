// The sealed app-facing error codes (audit L5): every `error.code` an app
// can branch on, with the HTTP status the platform answers it with. Two
// places carry them:
//
//   - a refusal of `ctx.*` (`ctx.objects`, `ctx.kv`, `ctx.http`, `ctx.jobs`,
//     ...) throws `PluginPlatformError` whose `code` is one of these (the
//     bridge forwards only these; anything else reads `internal_error`);
//   - a refused `ctx.api.call` (and the same stable operation over HTTP)
//     answers `{ ok: false, status, error: { code, message, details? } }`
//     with one of these as `code`. `details` reaches an app only for a code
//     that declares it (`details` below, a JSON Schema): projected to the
//     declared keys, its lists cut to their `maxItems`; every other code
//     carries none. The declaration is sealed with the code.
//
// One code per fact: `object_invalid` (never `object_invalid_record`),
// `installation_inactive` (never `plugin_inactive`), `internal_error` (never
// `internal`). The table is part of the versioned plugin ABI
// (`abi.protocol.snapshot.json`): a code is only ever added, and its status
// never changes. `apps/api/src/app-error-codes.test.ts` holds the producers
// an app reaches (the bridge, the app API dispatch, retries and the stable
// route modules) to it.

import { isAppErrorCodeName, type AppErrorCodeName } from "./app-error-code-names";

export interface AppErrorCodeEntry {
  /** The HTTP status an operation answers with it (a `ctx.*` refusal carries the code only). */
  readonly status: number;
  /** What happened, and what the app does about it. */
  readonly meaning: string;
  /** The `error.details` an app receives with it from `ctx.api.call` (JSON Schema); none when absent. */
  readonly details?: Readonly<Record<string, unknown>>;
}

const id = { type: "string" } as const;
/**
 * An object of required fields. Marked free of side effects so a bundle that
 * reaches this module without reading the table (an app's storefront code
 * importing one helper from the SDK's root) drops it whole.
 */
/* @__NO_SIDE_EFFECTS__ */ function fields(properties: Record<string, unknown>, optional: readonly string[] = []) {
  return {
    type: "object",
    properties,
    required: Object.keys(properties).filter((key) => !optional.includes(key)),
  } as const;
}

// A code's `details` (JSON Schema) is written in place, never through
// another table: a property read is a side effect to a bundler, so the table
// would stay in every bundle that reaches this module. A field is only ever
// added (protocolBreakingChanges refuses a removed or retyped one), and the
// code's `meaning` names each field an app reads.
export const APP_ERROR_CODES = {
  // ── Any operation ──
  validation_error: {
    status: 400,
    meaning: "A path, query or body value the operation refuses; the message names the first. When the operation's schema refused it, details.issues names the fields (the first 20: each its path, as keys and list indexes, and a message). A refusal with a machine-readable reason (a theme's, one of STOREFRONT_THEME_SAVE_REASONS) carries it as details.reason and on each issue it applies to. A path is into the operation's input; for an address it names the field within that address, and where the operation checks a normalised form of its input (products.create, orders.create), it is into that form.",
    details: fields({ reason: { type: "string" }, allowed: { type: "array", items: { type: "string" } }, issues: { type: "array", maxItems: 20, items: fields({ path: { type: "array", items: { anyOf: [{ type: "string" }, { type: "integer" }] } }, message: { type: "string" }, reason: { type: "string" } }, ["reason"]) } }, ["issues", "reason", "allowed"]),
  },
  invalid_cursor: { status: 400, meaning: "The cursor is not one this list issued for this order; start again from the first page." },
  unauthorized: { status: 401, meaning: "No valid credential." },
  forbidden: { status: 403, meaning: "The caller may not do this to this resource." },
  not_found: { status: 404, meaning: "The resource does not exist (or is not visible to the caller)." },
  conflict: { status: 409, meaning: "The resource is in a state that refuses the write; read it again." },
  payload_too_large: { status: 413, meaning: "The request body is over the operation's limit." },
  rate_limited: { status: 429, meaning: "Too many calls. Wait details.retryAfterSeconds, then retry with the same Idempotency-Key; an HTTP answer's Retry-After header says the same. An app's own limits are per minute, so one a ctx method throws (ctx.http.fetch, ctx.messaging) has passed after 60 seconds.", details: fields({ retryAfterSeconds: { type: "integer" } }) },
  internal_error: { status: 500, meaning: "The platform failed; nothing was promised. Retry with the same Idempotency-Key." },
  service_unavailable: { status: 503, meaning: "A dependency is unavailable right now; retry later." },

  // ── ctx.api.call ──
  api_unknown_operation: { status: 404, meaning: "No operation has that app name (the message names the app name for an operation id)." },
  api_operation_not_stable: { status: 403, meaning: "The operation is beta or internal; apps call stable operations only." },
  api_operation_forbidden: { status: 403, meaning: "No approved scope of the app covers the operation." },
  api_invalid_input: { status: 400, meaning: "The call's path, query, body or idempotencyKey is malformed (not a schema refusal)." },
  unknown_body_property: { status: 400, meaning: "The body names a field the operation does not declare." },
  installation_inactive: { status: 401, meaning: "The app is not active (stopped, failing, updating or uninstalled)." },
  contact_scope_required: { status: 403, meaning: "Filtering or searching by a buyer contact field needs its read_customer_* scope." },
  app_principal_required: { status: 403, meaning: "Only an app calls this operation." },
  app_scope_required: { status: 403, meaning: "The app's approved, active grant lacks the scope the operation needs." },

  // ── Retries (the Idempotency-Key header) ──
  idempotency_key_required: { status: 400, meaning: "The operation needs an Idempotency-Key." },
  idempotency_not_supported: { status: 400, meaning: "The operation takes no Idempotency-Key." },
  idempotency_key_invalid: { status: 400, meaning: "The Idempotency-Key is not 8 to 200 printable characters." },
  idempotency_key_reused: { status: 422, meaning: "The key was used for a different request; use a new key. The platform's key layer (within 24 hours) and the command's own record (after) answer it alike; only a payout's or reversal's own record also names the first one (details.payoutId, details.reversalId).", details: fields({ payoutId: id, reversalId: id }, ["payoutId", "reversalId"]) },
  idempotency_in_progress: { status: 409, meaning: "The first request with this key is still running; retry shortly." },
  idempotency_outcome_unknown: { status: 409, meaning: "A first request with this key may have committed before its answer was lost; read to check, and repeat with a new key only if it is missing." },
  idempotency_secret_not_replayed: { status: 409, meaning: "The first response carried a one-time secret, which is never replayed." },

  // ── Revisions and states (409: read the resource again, then retry) ──
  product_revision_conflict: { status: 409, meaning: "The product changed since its revision was read (a bulk run lists the product in its failures with this code)." },
  product_state_conflict: { status: 409, meaning: "The product is in a state (trashed, live) that refuses the write." },
  brand_revision_conflict: { status: 409, meaning: "The brand changed since its revision was read." },
  brand_state_conflict: { status: 409, meaning: "The brand is in a state that refuses the write." },
  category_revision_conflict: { status: 409, meaning: "The category changed since its revision was read." },
  category_state_conflict: { status: 409, meaning: "The category is in a state that refuses the write." },
  collection_revision_conflict: { status: 409, meaning: "The collection changed since its revision was read." },
  page_revision_conflict: { status: 409, meaning: "The page changed since its revision was read." },
  page_state_conflict: { status: 409, meaning: "The page is in a state that refuses the write." },
  promotion_revision_conflict: { status: 409, meaning: "The discount changed since its revision was read." },
  promotion_state_conflict: { status: 409, meaning: "The discount is in a state that refuses the write." },
  price_list_revision_conflict: { status: 409, meaning: "The price list changed since its revision was read." },
  navigation_revision_conflict: { status: 409, meaning: "The menu changed since its revision was read." },
  object_revision_conflict: { status: 409, meaning: "The object type changed since its revision was read." },
  supplier_revision_conflict: { status: 409, meaning: "The supplier changed since its revision was read." },
  purchase_order_revision_conflict: { status: 409, meaning: "The purchase order changed since its revision was read." },
  purchase_order_state_conflict: { status: 409, meaning: "The purchase order's status refuses the write (an ordered one's lines, a received or cancelled one)." },
  inventory_transfer_revision_conflict: { status: 409, meaning: "The stock transfer changed since its revision was read." },
  order_line_locked: { status: 409, meaning: "The order's line can no longer be changed: details.reason says why. `shipped` and `part_sent`: something was sent; `closed`, `archived`; `busy`: a courier booking is running, try again in a minute; `invoiced`: its invoice is issued and names the old answer.", details: fields({ reason: { type: "string", enum: ["shipped", "part_sent", "closed", "archived", "busy", "invoiced"] } }) },
  line_input_changes_price: { status: 409, meaning: "The new answer would change what the apps charge for the order, so nothing changed." },
  order_items_locked: { status: 409, meaning: "The order's items can't change now: details.reason says why (`busy`, `paying` and `refunding` pass; `held`: a card is held for the old total; `unfinished`: an online checkout nobody paid).", details: fields({ reason: { type: "string", enum: ["archived", "unfinished", "shipped", "closed", "busy", "invoice", "held", "paying", "refunding", "tax", "inventory"] } }) },
  order_edit_changed: { status: 409, meaning: "The edit comes to something else than its quote (a price, a tax rate). Quote it again." },
  order_revision_conflict: { status: 409, meaning: "The order changed since the revision the write named (`expectedRevision`) was read, or before the write committed." },
  stock_version_conflict: { status: 409, meaning: "The SKU's stock changed since the stockVersion the write named (`expectedStockVersion`) was read (a stock write, a counted line of a stock command); a bulk run lists the SKU in its failures with this code.", details: fields({ variantId: id }, ["variantId"]) },
  admin_order_create_request_mismatch: {
    status: 409,
    meaning: "The order request's key already belongs to another request: details.state is committed (details.orderId is the order it placed: read it, never place it again), processing (retry shortly) or failed (details.canRetryWithNewKey).",
    details: fields({ state: { type: "string", enum: ["committed", "processing", "failed"] }, canRetryWithNewKey: { type: "boolean" }, orderId: id }, ["orderId"]),
  },
  return_revision_conflict: { status: 409, meaning: "The return changed since its revision was read." },
  return_command_in_progress: { status: 409, meaning: "Another return command (a receipt, a racing request) is running on the order; retry shortly with the same key." },
  conversation_revision_conflict: { status: 409, meaning: "The conversation changed since its revision was read: a new message changes it too." },
  segment_revision_conflict: { status: 409, meaning: "The customer segment changed since its revision was read." },
  tax_region_revision_conflict: { status: 409, meaning: "The tax region changed since its revision was read." },
  tax_rate_revision_conflict: { status: 409, meaning: "The tax rate changed since its revision was read." },
  tax_class_revision_conflict: { status: 409, meaning: "The tax class changed since its revision was read." },
  tax_settings_revision_conflict: { status: 409, meaning: "The store's tax settings changed since their revision was read." },
  market_revision_conflict: { status: 409, meaning: "The market changed since its revision was read." },
  inventory_transfer_state_conflict: { status: 409, meaning: "The stock transfer's status refuses the write (a shipped one's lines, nothing left in transit)." },
  review_revision_conflict: { status: 409, meaning: "The review changed since its revision was read." },
  review_state_conflict: { status: 409, meaning: "The review's status cannot move to the one asked (a withdrawn review, a rejected one back to pending)." },
  shipping_zone_revision_conflict: { status: 409, meaning: "The shipping zone (or local pickup) changed since its revision was read." },
  shipping_profile_revision_conflict: { status: 409, meaning: "The shipping profile changed since its revision was read." },
  // Product attributes (attributes.*, attribute_values.*, attribute_groups.*, attribute_sets.*).
  attribute_revision_conflict: { status: 409, meaning: "The attribute changed since its revision was read." },
  attribute_value_revision_conflict: { status: 409, meaning: "The attribute value changed since its revision was read." },
  attribute_group_revision_conflict: { status: 409, meaning: "The attribute group changed since its revision was read." },
  attribute_set_revision_conflict: { status: 409, meaning: "The category's own attribute set changed since its revision was read." },

  // ── Domain refusals of stable operations ──
  price_changed: { status: 409, meaning: "A price moved since it was read; read it again." },
  phone_required: { status: 400, meaning: "The order needs the buyer's phone (cash on delivery, invoices, Bangladesh)." },
  sku_taken: { status: 409, meaning: "Another SKU has this code or barcode." },
  segment_name_taken: { status: 409, meaning: "Another customer segment has this name (any case)." },
  media_dependency_conflict: { status: 409, meaning: "The file is still used where it cannot be removed." },
  inventory_location_shortfall: { status: 409, meaning: "The location holds fewer units than the move takes." },
  quantity_exceeds_open: { status: 409, meaning: "A receipt takes more units than its line still has to come (ordered and not received, or in transit)." },
  stock_committed: { status: 409, meaning: "Fewer units are free to move than the move takes: the rest are committed to orders." },
  variant_retired: { status: 409, meaning: "The SKU was retired from its product; restore it or leave it out." },
  supplier_has_open_purchase_orders: { status: 409, meaning: "Purchase orders are still expected from the supplier; receive or cancel them first." },
  menu_in_trash: { status: 409, meaning: "The menu is in the trash." },
  handle_unresolved: {
    status: 422,
    meaning: "No category or collection has the handle; details.unresolved lists them (the first 20, each its kind and handle).",
    details: fields({ unresolved: { type: "array", maxItems: 20, items: fields({ kind: { type: "string" }, handle: { type: "string" } }) } }),
  },
  section_not_found: { status: 404, meaning: "No section with that id is on the page." },
  template_not_owned: { status: 403, meaning: "An app applies only its own templates." },
  template_unavailable: { status: 422, meaning: "The template does not fit the store's theme." },
  object_type_taken: { status: 409, meaning: "An object type with that name exists." },
  object_limit: { status: 409, meaning: "The store holds the most object types it may." },
  // `declineCode`: why, in the provider's short code; `authentication_required` is the bank asking for the buyer (docs/commerce-hooks.md).
  payment_declined: { status: 422, meaning: "The provider declined the charge; nothing was taken.", details: fields({ declineCode: { type: "string" } }, ["declineCode"]) },
  payment_outcome_unknown: { status: 503, meaning: "The provider's answer is unknown; retry with the same Idempotency-Key to learn it." },
  payment_in_progress: { status: 409, meaning: "Another payment of the order is still open: a charge or a payment page being set up right now (retry shortly), or a payment page the buyer could still pay (payments.create names it in details.paymentAttemptId and records anyway with allowOpenAttempt).", details: fields({ paymentAttemptId: id, status: { type: "string" } }, ["paymentAttemptId", "status"]) },
  payment_not_possible: { status: 409, meaning: "The order or saved method cannot be charged now." },
  payment_method_customer_mismatch: { status: 422, meaning: "The saved method belongs to another customer than the order's." },
  provider_invalid_response: { status: 503, meaning: "A provider answered something invalid (another order, a malformed answer); treat the outcome as unknown and retry with the same Idempotency-Key." },
  app_gift_card_limit: { status: 403, meaning: "The app reached the merchant's daily gift card value limit." },
  payout_provider_unavailable: { status: 422, meaning: "The payout provider is not an installed, active, set-up payout provider; nothing was recorded." },
  payout_reversal_unsupported: { status: 422, meaning: "The payout's provider cannot reverse payouts (it does not implement reversePayout); nothing was recorded." },
  payout_not_reversible: { status: 409, meaning: "Only a paid payout can be reversed (details.status is the payout's).", details: fields({ payoutId: id, status: { type: "string" } }) },
  payout_reversal_exceeds_payout: { status: 409, meaning: "The reversal takes back more than the payout has left to give back (details.reversibleMinor), or the payout already has 20 reversals.", details: fields({ payoutId: id, reversibleMinor: { type: "integer", minimum: 0 } }) },
  payout_reversal_currency_mismatch: { status: 422, meaning: "A reversal is in its payout's currency (details.currency).", details: fields({ payoutId: id, currency: { type: "string" } }) },
  payout_reversal_outcome_unknown: { status: 503, meaning: "The reversal is recorded (details.reversalId) but the provider's answer is unknown; repeat the same request with the same Idempotency-Key to resume it, never applied twice.", details: fields({ payoutId: id, reversalId: id }) },
  payout_outcome_unknown: { status: 503, meaning: "The payout is recorded (details.payoutId) but the provider's answer is unknown; repeat the same request with the same Idempotency-Key to resubmit it, never sent twice.", details: fields({ payoutId: id }) },
  conversation_channel_unavailable: { status: 422, meaning: "The thread's chat channel has no installed, active, set-up messaging provider to carry a public reply; add an internal note or set the app up." },
  pay_link_refused: { status: 422, meaning: "The reply's pay link cannot go (details.reason): `not_their_order`, `nothing_to_pay` (paid or closed), `not_payable` (no online method, a held card, or a checkout that ran out), `links_off` (staff turned them off), or `no_chat_channel` (the buyer reads the thread on their order page). Nothing was posted.", details: fields({ reason: { type: "string" } }) },
  sales_channel_product_unpublished: { status: 422, meaning: "An order or quote on an app's sales channel names a product not published to it (details.productIds); publish it to the channel first. Nothing was written.", details: fields({ salesChannelId: id, productIds: { type: "array", items: id } }) },
  pos_sales_channel_not_owned: { status: 403, meaning: "An app sells in person only from its own sales channel (`<app id>:<channel>`, declared in its manifest)." },
  pos_location_unavailable: { status: 422, meaning: "The sale's location does not exist or is archived." },
  pos_location_not_on_channel: { status: 422, meaning: "The sales channel does not sell from the sale's location." },
  pos_staff_unknown: { status: 422, meaning: "No active staff member has the sale's staffMemberId." },
  pos_tender_short: { status: 422, meaning: "The sale's tenders do not cover its total; nothing was written." },
  pos_change_without_cash: { status: 422, meaning: "The tenders exceed the total by more than their cash: only cash gives change; nothing was written." },
  digital_access_order_unpaid: { status: 409, meaning: "The order is not paid yet: digital goods go out once it is." },
  digital_access_order_closed: { status: 409, meaning: "The order was cancelled, refunded or returned, so it gives no digital access." },
  digital_access_order_on_hold: { status: 409, meaning: "The order is on hold for review; digital access waits for the hold's release." },
  digital_access_awaiting_confirmation: { status: 409, meaning: "The store hands digital goods over only after staff confirm the order." },
  digital_access_nothing_owed: { status: 409, meaning: "Every unit of the order line was refunded, so it gives no digital access." },
  digital_access_keys_not_owed: { status: 409, meaning: "Licence keys go out only with a line's delivery; the line was handed over without this key pool." },
  digital_asset_not_on_line: { status: 422, meaning: "The order line's product and variant do not deliver this digital item." },
  digital_asset_not_ready: { status: 409, meaning: "The digital item is not ready to deliver (its file is still uploading, or it is archived)." },
  digital_keys_exhausted: { status: 409, meaning: "The licence-key pool has too few keys for the line; the store imports more." },
  reviews_disabled: { status: 403, meaning: "The store is not taking reviews (its reviews setting is off)." },
  review_exists: { status: 409, meaning: "The buyer already has a live review of the product, or the order line has its review; details.reviewId names it.", details: fields({ reviewId: id }) },
  review_not_eligible: { status: 409, meaning: "The order line was not handed over on a delivered order, or its review window closed." },
  review_not_verifiable: { status: 422, meaning: "A verified purchase needs a delivered order line of the review's customer; nothing was written." },

  // ── ctx refusals (PluginPlatformError.code) ──
  object_undeclared_type: { status: 400, meaning: "The manifest declares no object type of that name." },
  object_invalid_id: { status: 400, meaning: "The record id is not valid." },
  object_invalid: { status: 400, meaning: "The record, patch or type does not match its declaration." },
  object_record_too_large: { status: 413, meaning: "The record is over the size limit." },
  object_response_too_large: { status: 400, meaning: "A single record is over the list response budget; get it directly." },
  object_invalid_index_value: { status: 400, meaning: "An indexed field holds a value the index cannot store." },
  object_unindexed_query: { status: 400, meaning: "The query filters or sorts by a field no index leads with." },
  object_index_building: { status: 409, meaning: "An index or total an update just added is still being built over the records there were; try again later (`details.percent` is how much is done).", details: fields({ percent: { type: "integer" } }, ["percent"]) },
  object_undeclared_total: { status: 400, meaning: "The object type declares no total of that name." },
  object_totals_too_wide: { status: 400, meaning: "The total adds up too many rows, answers too many groups or has a sum past the largest whole number kept exact; narrow where." },
  object_invalid_cursor: { status: 400, meaning: "The object query cursor is not valid." },
  object_unique_violation: { status: 409, meaning: "Another record holds the unique value." },
  object_conflict: { status: 409, meaning: "The record changed since it was read (or exists when it must not), or other writes were in the way; nothing was written, so read it and try again." },
  object_invalid_batch: { status: 400, meaning: "The batch is empty, too large or repeats a record." },
  object_not_found: { status: 404, meaning: "The record does not exist." },
  object_forbidden: { status: 403, meaning: "The app may not reach that object type." },
  object_read_only: { status: 403, meaning: "The record is another app's: an app reads those it names in readAppObjects and never writes them." },
  page_exists: { status: 409, meaning: "The store has a page at that address; choose another slug." },
  landing_page_limit: { status: 409, meaning: "The theme holds the most landing pages it may; ask staff to remove one." },
  object_out_of_range: { status: 400, meaning: "increment would leave the field's bounds; nothing changed." },
  kv_invalid_key: { status: 400, meaning: "The key is not valid." },
  kv_value_too_large: { status: 413, meaning: "The value is over the size limit." },
  kv_invalid_ttl: { status: 400, meaning: "The TTL is not valid." },
  kv_conflict: { status: 409, meaning: "compareAndSet found another revision." },
  kv_invalid_revision: { status: 400, meaning: "The revision is not valid." },
  http_not_allowed: { status: 403, meaning: "The host is not on the app's approved hosts." },
  http_invalid_request: { status: 400, meaning: "The request is malformed or sets a forbidden header." },
  http_too_many_redirects: { status: 400, meaning: "The request redirected too many times." },
  http_timeout: { status: 504, meaning: "The remote host did not answer in time." },
  http_failed: { status: 502, meaning: "The request could not be completed." },
  custom_fields_undeclared: { status: 400, meaning: "The manifest declares no such custom field." },
  custom_fields_invalid: { status: 400, meaning: "A custom field value does not match its definition." },
  messaging_not_allowed: { status: 403, meaning: "The grant does not allow this message." },
  messaging_recipient_not_allowed: { status: 400, meaning: "The address is neither a staff member's nor held in a declared recipient field, and the app lacks send_messages_any." },
  messaging_invalid: { status: 400, meaning: "The message is malformed." },
  messaging_unavailable: { status: 503, meaning: "No delivery channel is available." },
  timeline_not_allowed: { status: 403, meaning: "The grant does not allow writing the order timeline." },
  timeline_undeclared: { status: 403, meaning: "The manifest declares no such timeline entry." },
  timeline_invalid: { status: 422, meaning: "The timeline entry is malformed." },
  timeline_not_found: { status: 404, meaning: "The order does not exist." },
  orders_not_allowed: { status: 403, meaning: "The grant does not allow the order action." },
  orders_invalid: { status: 422, meaning: "The order action is malformed." },
  orders_not_found: { status: 404, meaning: "The order does not exist." },
  orders_hold_not_found: { status: 404, meaning: "The app placed no hold on the order." },
  orders_conflict: { status: 409, meaning: "The order changed since its revision was read; read it again." },
  customers_not_allowed: { status: 403, meaning: "The grant does not allow the customer action." },
  customers_invalid: { status: 422, meaning: "The customer action is malformed." },
  customers_not_found: { status: 404, meaning: "The customer does not exist." },
  customer_roles_limit: { status: 409, meaning: "The customer holds the most app roles they may." },
  jobs_undeclared: { status: 404, meaning: "The manifest declares no such job." },
  jobs_not_allowed: { status: 403, meaning: "The person this run is for may not use the app any more." },
  jobs_invalid: { status: 422, meaning: "The job input is malformed." },
  jobs_limit: { status: 429, meaning: "The app has as many jobs running, or waiting for their time, as it may." },
  jobs_not_found: { status: 404, meaning: "The job does not exist." },
  jobs_key_reused: { status: 422, meaning: "The job key was used for a different input." },
  jobs_unavailable: { status: 501, meaning: "This platform version does not run app background jobs." },
  files_invalid: { status: 422, meaning: "What was given for the file cannot be used: its id, type, size, offset or data. The message says which, and what to write." },
  files_not_found: { status: 404, meaning: "The file does not exist, is another app's, or was deleted (by the app, or by the platform at its end)." },
  files_unavailable: { status: 501, meaning: "This platform version cannot do that with an app's files." },
  customers_unavailable: { status: 501, meaning: "This platform version does not keep app customer roles." },
  settings_key_unavailable: { status: 503, meaning: "The app's secret settings cannot be read right now." },
  quota_storage: { status: 507, meaning: "The app is over its storage quota." },
  quota_subrequests: { status: 429, meaning: "The run made the most platform calls it may." },
} as const satisfies Record<AppErrorCodeName, AppErrorCodeEntry>;

export type AppErrorCode = keyof typeof APP_ERROR_CODES;

/** The codes a `ctx.*` object refusal carries (`ObjectError`). */
export type ObjectErrorCode = Extract<AppErrorCode, `object_${string}`>;

/** Whether `value` is a sealed code: read from the names alone, so the runtime that asks never carries the table. */
export function isAppErrorCode(value: unknown): value is AppErrorCode {
  return isAppErrorCodeName(value);
}

// The names of the sealed app-facing error codes (app-errors.ts), and nothing
// else: what an app's runtime needs to tell a platform refusal it can branch on
// from the platform's own failure (`rehydrate` in the SDK runtime). Every app
// bundles the runtime, so the table's meanings and details schemas stay out of
// this leaf. `APP_ERROR_CODES` is typed against this list both ways (each name
// has its entry, and no entry is unnamed), so they cannot drift.

export const APP_ERROR_CODE_NAMES = [
  "validation_error", "invalid_cursor", "unauthorized", "forbidden", "not_found", "conflict", "payload_too_large",
  "rate_limited", "internal_error", "service_unavailable", "api_unknown_operation", "api_operation_not_stable",
  "api_operation_forbidden", "api_invalid_input", "unknown_body_property", "installation_inactive",
  "contact_scope_required", "app_principal_required", "app_scope_required", "idempotency_key_required",
  "idempotency_not_supported", "idempotency_key_invalid", "idempotency_key_reused", "idempotency_in_progress",
  "idempotency_outcome_unknown", "idempotency_secret_not_replayed", "product_revision_conflict",
  "product_state_conflict", "brand_revision_conflict", "brand_state_conflict", "category_revision_conflict",
  "category_state_conflict", "collection_revision_conflict", "page_revision_conflict", "page_state_conflict",
  "promotion_revision_conflict", "promotion_state_conflict", "price_list_revision_conflict",
  "navigation_revision_conflict", "object_revision_conflict", "supplier_revision_conflict",
  "purchase_order_revision_conflict", "purchase_order_state_conflict", "inventory_transfer_revision_conflict",
  "order_revision_conflict", "stock_version_conflict", "admin_order_create_request_mismatch",
  "return_revision_conflict", "return_command_in_progress", "segment_revision_conflict", "conversation_revision_conflict",
  "tax_region_revision_conflict", "tax_rate_revision_conflict", "tax_class_revision_conflict",
  "tax_settings_revision_conflict", "market_revision_conflict", "inventory_transfer_state_conflict",
  "review_revision_conflict", "review_state_conflict", "shipping_zone_revision_conflict",
  "shipping_profile_revision_conflict", "attribute_revision_conflict", "attribute_value_revision_conflict",
  "attribute_group_revision_conflict", "attribute_set_revision_conflict", "price_changed", "phone_required",
  "sku_taken", "segment_name_taken", "media_dependency_conflict", "inventory_location_shortfall",
  "quantity_exceeds_open", "stock_committed", "variant_retired", "supplier_has_open_purchase_orders",
  "menu_in_trash", "handle_unresolved", "section_not_found",
  "template_not_owned", "template_unavailable", "object_type_taken", "object_limit", "payment_declined",
  "payment_outcome_unknown", "payment_in_progress", "payment_not_possible", "payment_method_customer_mismatch",
  "provider_invalid_response", "app_gift_card_limit", "payout_provider_unavailable", "payout_reversal_unsupported",
  "payout_not_reversible", "payout_reversal_exceeds_payout", "payout_reversal_currency_mismatch",
  "payout_reversal_outcome_unknown", "payout_outcome_unknown", "conversation_channel_unavailable", "pay_link_refused",
  "sales_channel_product_unpublished", "pos_sales_channel_not_owned", "pos_location_unavailable",
  "pos_location_not_on_channel", "pos_staff_unknown", "pos_tender_short", "pos_change_without_cash",
  "digital_access_order_unpaid", "digital_access_order_closed", "digital_access_order_on_hold",
  "digital_access_awaiting_confirmation", "digital_access_nothing_owed", "digital_access_keys_not_owed",
  "digital_asset_not_on_line", "digital_asset_not_ready", "digital_keys_exhausted", "reviews_disabled",
  "review_exists", "review_not_eligible", "review_not_verifiable", "object_undeclared_type", "object_invalid_id",
  "object_invalid", "object_record_too_large", "object_response_too_large", "object_invalid_index_value",
  "object_unindexed_query", "object_invalid_cursor", "object_unique_violation", "object_conflict",
  "object_invalid_batch", "object_not_found", "object_forbidden", "object_out_of_range",
  "object_index_building", "object_undeclared_total", "object_totals_too_wide", "kv_invalid_key",
  "kv_value_too_large", "kv_invalid_ttl", "kv_conflict", "kv_invalid_revision", "http_not_allowed",
  "http_invalid_request", "http_too_many_redirects", "http_timeout", "http_failed", "custom_fields_undeclared",
  "custom_fields_invalid", "messaging_not_allowed", "messaging_recipient_not_allowed", "messaging_invalid",
  "messaging_unavailable", "timeline_not_allowed", "timeline_undeclared", "timeline_invalid", "timeline_not_found",
  "orders_not_allowed", "orders_invalid", "orders_not_found", "orders_hold_not_found", "orders_conflict",
  "customers_not_allowed", "customers_invalid", "customers_not_found", "customer_roles_limit", "jobs_undeclared", "jobs_not_allowed",
  "jobs_invalid", "jobs_limit", "jobs_not_found", "jobs_key_reused", "jobs_unavailable", "files_invalid",
  "files_not_found", "files_unavailable", "customers_unavailable", "settings_key_unavailable", "quota_storage",
  "quota_subrequests", "object_read_only", "page_exists", "landing_page_limit", "order_line_locked",
  "line_input_changes_price", "order_items_locked", "order_edit_changed",
] as const;
export type AppErrorCodeName = (typeof APP_ERROR_CODE_NAMES)[number];

/** Whether `value` names a sealed code (`isAppErrorCode` in app-errors.ts reads the same list, typed by the table). */
export function isAppErrorCodeName(value: unknown): value is AppErrorCodeName {
  return typeof value === "string" && (APP_ERROR_CODE_NAMES as readonly string[]).includes(value);
}

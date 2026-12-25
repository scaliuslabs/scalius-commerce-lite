// A finished order with every place its buyer, staff, an app or a courier can
// leave words, written the way the modules write them, for both engines (plain
// SQL, checks and triggers on). `WORDS` are gone after the buyer's erasure;
// `BOOKS` reads what must still be there.

/** Every one of these is somewhere in the rows below, and nowhere after the erasure. */
export const WORDS = [
  "For Ayesha, always yours", "Ayesha Siddika", "ayesha@example.test", "Happy birthday Ayu", "Left eye -2.25", "Blood group O negative",
  "The ring did not fit my mother", "Her finger is swollen", "Shouted at our driver", "Box opened by his wife", "Rahim paid through his cousin",
  "Refund because of her illness", "Ring the blue door twice", "Guard asked who he is", "My husband never ordered this", "r***@example.test",
  "2f1a_plain_hash_of_the_phone", "550 mailbox of rahim", "Blue house by the mosque", "difficult person", "Card for my sister in law", "Risk: same phone, five names",
  "Refused twice, says he is ill", "Is a doctor, call after nine",
];

const line = (id: string, properties: unknown[]) => `
  INSERT INTO order_items (id, order_id, product_id, variant_id, product_name, quantity, unit_price_minor, fulfillment_type, properties, properties_price_minor)
    VALUES ('${id}', 'ord_w', 'prod_w', 'var_w', 'Ring', 1, 100000, 'ship', '${JSON.stringify(properties)}', 500);`;

export const ENTRIES = [
  { key: "engraving", type: "text", label: "Engraving", value: "For Ayesha, always yours", displayValue: "For Ayesha, always yours", priceMinor: 500 },
  { key: "size", type: "select", label: "Size", value: "m", displayValue: "Medium", priceMinor: 0 },
  { key: "_gc_recipient_email", type: "text", label: "Recipient", value: "ayesha@example.test", displayValue: "ayesha@example.test", priceMinor: 0 },
  { key: "_adjustment", type: "text", label: "Add-on", value: "Lenses", displayValue: "Lenses", priceMinor: 0, appId: "acme.lens", details: ["Left eye -2.25"] },
];

export const WORDS_ON_AN_ORDER = `
  INSERT INTO customers (id, name, phone, email, origin, account_claimed_at) VALUES ('acct_w', 'Rahim', '+8801711111111', 'rahim@example.test', 'account', 1780000000);
  INSERT INTO products (id, name, price_minor, slug, is_active) VALUES ('prod_w', 'Ring', 100000, 'ring', 1);
  INSERT INTO product_variants (id, product_id, sku, price_minor, stock, reserved_stock, is_default, track_inventory) VALUES ('var_w', 'prod_w', 'RING', 100000, 10, 0, 1, 1);
  INSERT INTO orders (id, customer_id, account_owner_customer_id, customer_name, customer_phone, customer_email, shipping_address, city, zone, total_amount_minor, subtotal_amount_minor, status, attributes)
    VALUES ('ord_w', 'acct_w', 'acct_w', 'Rahim', '+8801711111111', 'rahim@example.test', 'House 1', 'c', 'z', 200000, 200000, 'confirmed', '{"acme.care.blood":"Blood group O negative"}');
  ${line("item_w", ENTRIES)}
  ${line("item_plain", ENTRIES.slice(1, 2))}
  INSERT INTO order_fulfillments (id, order_id, kind, request_key, actor_type) VALUES ('ful_w', 'ord_w', 'ship', 'key_ful_w', 'admin');
  INSERT INTO order_fulfillment_lines (id, fulfillment_id, order_id, order_item_id, quantity) VALUES ('fln_w', 'ful_w', 'ord_w', 'item_w', 1), ('fln_plain', 'ful_w', 'ord_w', 'item_plain', 1);
  UPDATE orders SET status = 'delivered' WHERE id = 'ord_w';
  INSERT INTO order_events (id, order_id, kind, body, data) VALUES
    ('oev_w_comment', 'ord_w', 'comment', 'Shouted at our driver', NULL),
    ('oev_w_request', 'ord_w', 'request_submitted', 'The ring did not fit my mother', '{"type":"return","reason":"The ring did not fit my mother"}'),
    ('oev_w_app', 'ord_w', 'app_event', 'Risk: same phone, five names', '{"pluginId":"acme.risk","kind":"check","title":"Checked","fields":{"seen":"Risk: same phone, five names"}}'),
    ('oev_w_refund', 'ord_w', 'refund_recorded', 'Refund because of her illness', '{"amount":500}'),
    ('oev_w_refund2', 'ord_w', 'refund_recorded', 'returned_items', '{"amount":10}'),
    ('oev_w_status', 'ord_w', 'status_changed', NULL, '{"status":"delivered"}');
  INSERT INTO order_returns (id, order_id, reason, notes, actor_type) VALUES ('ret_w', 'ord_w', 'The ring did not fit my mother', 'Shouted at our driver', 'customer');
  INSERT INTO order_return_lines (id, return_id, order_id, order_item_id, variant_id, requested_quantity, reason, notes) VALUES ('rln_w', 'ret_w', 'ord_w', 'item_w', 'var_w', 1, 'Her finger is swollen', 'Box opened by his wife');
  UPDATE order_return_lines SET approved_quantity = 1 WHERE id = 'rln_w';
  UPDATE order_returns SET status = 'approved' WHERE id = 'ret_w';
  UPDATE order_returns SET status = 'receiving', active_order_key = 'ord_w', active_command_key = 'command-key-w', active_command_hash = 'hash', active_command_type = 'receive', active_command_started_at = 1780000000 WHERE id = 'ret_w';
  INSERT INTO order_return_commands (id, order_id, return_id, command_key, command_type, request_hash, request_payload, status, response_payload, actor_type)
    VALUES ('cmd_w', 'ord_w', 'ret_w', 'command-key-w', 'receive', 'hash', '{"lines":[{"lineId":"rln_w","notes":"Box opened by his wife"}]}', 'processing', '{"returnId":"ret_w"}', 'admin');
  INSERT INTO order_return_receipt_lines (id, command_id, return_id, return_line_id, order_id, variant_id, received_quantity, restock_quantity, damaged_quantity, actor_type, notes)
    VALUES ('rrl_w', 'cmd_w', 'ret_w', 'rln_w', 'ord_w', 'var_w', 1, 0, 1, 'admin', 'Box opened by his wife');
  UPDATE order_return_commands SET status = 'committed' WHERE id = 'cmd_w';
  UPDATE order_returns SET status = 'completed', active_order_key = NULL, active_command_key = NULL, active_command_hash = NULL, active_command_type = NULL, active_command_started_at = NULL WHERE id = 'ret_w';
  INSERT INTO order_support_requests (id, order_id, customer_id, type, reason) VALUES ('req_w', 'ord_w', 'acct_w', 'return', 'The ring did not fit my mother');
  INSERT INTO order_holds (id, order_id, plugin_id, app_name, reason) VALUES ('ohd_${"c".repeat(32)}', 'ord_w', 'acme.risk', 'Risk', 'Risk: same phone, five names');
  INSERT INTO order_amendments (id, order_id, idempotency_key_hash, request_hash, expected_version, resulting_version, before_snapshot, after_snapshot, response_payload)
    VALUES ('oam_w', 'ord_w', '${"a".repeat(64)}', '${"b".repeat(64)}', 1, 2, '{"order":{"customerName":"Rahim","shippingAddress":"Blue house by the mosque"}}', '{"order":{"customerName":"Rahim","shippingAddress":"Blue house by the mosque"}}', '{"id":"ord_w"}');
  INSERT INTO delivery_shipments (id, order_id, status, tracking_id, note, metadata) VALUES
    ('shp_w', 'ord_w', 'delivered', 'TRACK-1', 'Ring the blue door twice', '{"requestKey":"k","note":"Ring the blue door twice"}'),
    ('shp_waits', 'ord_w', 'delivered', 'TRACK-2', NULL, '{"note":"Ring the blue door twice","reconciliation":{"required":true,"reason":"courier_report"}}');
  INSERT INTO cod_tracking (id, order_id, cod_status, failure_note) VALUES ('cod_w', 'ord_w', 'failed', 'Refused twice, says he is ill');
  INSERT INTO order_payments (id, order_id, payment_method, payment_type, status, amount_minor, metadata) VALUES
    ('pay_w', 'ord_w', 'recorded', 'full', 'succeeded', 200000, '{"via":"bank","reference":"TRX-9","note":"Rahim paid through his cousin"}'),
    ('ref_w', 'ord_w', 'recorded', 'refund', 'refunded', 50000, '{"gateway":"recorded","reason":"Refund because of her illness"}');
  INSERT INTO refund_attempts (id, attempt_key, refund_group_id, order_id, source_payment_id, refund_payment_id, gateway, reason, request_hash, provider_idempotency_key, refund_reference, amount_minor, metadata)
    VALUES ('rat_w', 'attempt-w', 'group-w', 'ord_w', 'pay_w', 'ref_w', 'recorded', 'Refund because of her illness', 'hash', 'idem-w', 'REF-1', 50000, '{"reason":"Refund because of her illness","refundGroupId":"group-w"}');
  INSERT INTO payment_disputes (id, order_id, payment_id, gateway, dispute_ref, amount_minor, currency, reason, buyer_message)
    VALUES ('dsp_w', 'ord_w', 'pay_w', 'recorded', 'DSP-1', 1000, 'BDT', 'fraudulent', 'My husband never ordered this');
  INSERT INTO order_payment_recovery_challenges (challenge_key, order_id, delivery_key, method, channel, identifier_hash, identifier_masked, code_hash, resend_available_at, expires_at)
    VALUES ('chal_w', 'ord_w', 'del_w', 'email', 'email', 'hash', 'r***@example.test', 'hash', 1780000000, 1780000600);
  INSERT INTO gift_cards (id, code_hash, code_ciphertext, code_last4, currency_code, initial_amount_minor, source, source_order_id, source_order_item_id, source_unit_index, recipient_name, recipient_email, message, note)
    VALUES ('gc_words_0001', 'code_hash_w', 'cipher', '1234', 'BDT', 5000, 'purchase', 'ord_w', 'item_w', 0, 'Ayesha Siddika', 'ayesha@example.test', 'Happy birthday Ayu', 'Card for my sister in law');
  INSERT INTO notification_outbox (id, dedupe_key, subject_type, subject_id, order_id, audience, notification_type, source, payload, status, last_error) VALUES
    ('ono_w', 'order:w', 'order', 'ord_w', 'ord_w', 'customer', 'order_created', 'checkout', '{"total":1}', 'sent', '550 mailbox of rahim'),
    ('ono_card', 'card:w', 'gift_card', 'gc_words_0001', NULL, 'customer', 'gift_card_issued', 'issue', '{}', 'sent', NULL),
    ('ono_staff', 'staff:w', 'order', 'ord_w', 'ord_w', 'staff', 'order_created', 'checkout', '{"total":1}', 'sent', NULL);
  INSERT INTO notification_delivery_receipts (id, receipt_key, outbox_id, subject_type, subject_id, order_id, notification_type, channel, provider, recipient_hash, recipient_masked, status, raw_response, last_error) VALUES
    ('rcp_w', 'ono_w:email:2f1a_plain_hash_of_the_phone', 'ono_w', 'order', 'ord_w', 'ord_w', 'order_created', 'email', 'email', '2f1a_plain_hash_of_the_phone', 'r***@example.test', 'failed', '550 mailbox of rahim', '550 mailbox of rahim'),
    ('rcp_card', 'ono_card:email:2f1a_plain_hash_of_the_phone', 'ono_card', 'gift_card', 'gc_words_0001', NULL, 'gift_card_issued', 'email', 'email', '2f1a_plain_hash_of_the_phone', 'r***@example.test', 'accepted', NULL, NULL),
    ('rcp_staff', 'ono_staff:email:staff_hash', 'ono_staff', 'order', 'ord_w', 'ord_w', 'order_created', 'email', 'email', 'staff_hash', 'n***@shop.test', 'accepted', NULL, NULL);
  INSERT INTO customer_tag_links (customer_id, tag) VALUES ('acct_w', 'difficult person');
  INSERT INTO custom_field_definitions (id, owner_type, namespace, key, name, type) VALUES
    ('cfd_words_01', 'order', 'custom', 'about', 'About', 'multi_line_text'), ('cfd_number_01', 'order', 'custom', 'boxes', 'Boxes', 'integer');
  INSERT INTO custom_field_values (definition_id, owner_type, owner_id, value) VALUES
    ('cfd_words_01', 'order', 'ord_w', 'Is a doctor, call after nine'), ('cfd_number_01', 'order', 'ord_w', '3');
  UPDATE orders SET notes = 'Guard asked who he is' WHERE id = 'ord_w';
`;

/** What the erasure leaves on the same rows, as one statement a fact. */
export const BOOKS: Array<{ sql: string; rows: Array<Record<string, unknown>> }> = [
  { sql: "SELECT customer_name, attributes, total_amount_minor, status FROM orders WHERE id = 'ord_w'", rows: [{ customer_name: "[erased]", attributes: "{}", total_amount_minor: 200000, status: "delivered" }] },
  { sql: "SELECT id, quantity, unit_price_minor, properties_price_minor FROM order_items WHERE order_id = 'ord_w' ORDER BY id", rows: [{ id: "item_plain", quantity: 1, unit_price_minor: 100000, properties_price_minor: 500 }, { id: "item_w", quantity: 1, unit_price_minor: 100000, properties_price_minor: 500 }] },
  { sql: "SELECT id, kind, body FROM order_events WHERE id LIKE 'oev_w%' ORDER BY id", rows: [
    { id: "oev_w_app", kind: "app_event", body: "[erased]" }, { id: "oev_w_comment", kind: "comment", body: "[erased]" },
    { id: "oev_w_refund", kind: "refund_recorded", body: "[erased]" }, { id: "oev_w_refund2", kind: "refund_recorded", body: "returned_items" },
    { id: "oev_w_request", kind: "request_submitted", body: "[erased]" }, { id: "oev_w_status", kind: "status_changed", body: null },
  ] },
  { sql: "SELECT reason, notes, status FROM order_returns", rows: [{ reason: "[erased]", notes: null, status: "completed" }] },
  { sql: "SELECT received_quantity, damaged_quantity, notes FROM order_return_receipt_lines", rows: [{ received_quantity: 1, damaged_quantity: 1, notes: null }] },
  { sql: "SELECT type, reason FROM order_support_requests", rows: [{ type: "return", reason: "[erased]" }] },
  { sql: "SELECT id, tracking_id, note FROM delivery_shipments ORDER BY id", rows: [{ id: "shp_w", tracking_id: "TRACK-1", note: null }, { id: "shp_waits", tracking_id: "TRACK-2", note: null }] },
  { sql: "SELECT id, amount_minor FROM order_payments ORDER BY id", rows: [{ id: "pay_w", amount_minor: 200000 }, { id: "ref_w", amount_minor: 50000 }] },
  { sql: "SELECT reason, amount_minor FROM refund_attempts", rows: [{ reason: "[erased]", amount_minor: 50000 }] },
  { sql: "SELECT reason, buyer_message FROM payment_disputes", rows: [{ reason: "fraudulent", buyer_message: null }] },
  { sql: "SELECT code_ciphertext, code_last4, initial_amount_minor, status FROM gift_cards", rows: [{ code_ciphertext: "cipher", code_last4: "1234", initial_amount_minor: 5000, status: "active" }] },
  { sql: "SELECT id, receipt_key, recipient_hash, recipient_masked, status FROM notification_delivery_receipts ORDER BY id", rows: [
    { id: "rcp_card", receipt_key: "erased:rcp_card", recipient_hash: "erased", recipient_masked: null, status: "accepted" },
    { id: "rcp_staff", receipt_key: "ono_staff:email:staff_hash", recipient_hash: "staff_hash", recipient_masked: "n***@shop.test", status: "accepted" },
    { id: "rcp_w", receipt_key: "erased:rcp_w", recipient_hash: "erased", recipient_masked: null, status: "failed" },
  ] },
  { sql: "SELECT value FROM custom_field_values", rows: [{ value: "3" }] },
];

/** JSON columns, compared parsed: PostgreSQL writes the same facts with other spacing. */
export const JSON_BOOKS: Array<{ sql: string; value: unknown }> = [
  { sql: "SELECT properties AS value FROM order_items WHERE id = 'item_w'", value: [
    { ...ENTRIES[0], value: "[erased]", displayValue: "[erased]" },
    ENTRIES[1],
    { ...ENTRIES[2], value: "[erased]", displayValue: "[erased]" },
    { key: "_adjustment", type: "text", label: "Add-on", value: "Lenses", displayValue: "Lenses", priceMinor: 0, appId: "acme.lens" },
  ] },
  { sql: "SELECT properties AS value FROM order_items WHERE id = 'item_plain'", value: [ENTRIES[1]] },
  { sql: "SELECT data AS value FROM order_events WHERE id = 'oev_w_request'", value: { type: "return" } },
  { sql: "SELECT data AS value FROM order_events WHERE id = 'oev_w_app'", value: { pluginId: "acme.risk", kind: "check", title: "Checked" } },
  { sql: "SELECT data AS value FROM order_events WHERE id = 'oev_w_status'", value: { status: "delivered" } },
  { sql: "SELECT metadata AS value FROM delivery_shipments WHERE id = 'shp_waits'", value: { reconciliation: { required: true, reason: "courier_report" } } },
  { sql: "SELECT metadata AS value FROM delivery_shipments WHERE id = 'shp_w'", value: null },
  { sql: "SELECT metadata AS value FROM order_payments WHERE id = 'pay_w'", value: { via: "bank", reference: "TRX-9" } },
  { sql: "SELECT metadata AS value FROM order_payments WHERE id = 'ref_w'", value: { gateway: "recorded" } },
  { sql: "SELECT metadata AS value FROM refund_attempts", value: { refundGroupId: "group-w" } },
];

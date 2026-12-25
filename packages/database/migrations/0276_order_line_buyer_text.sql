-- The names a line's buyer read, beside the merchant's, for an order placed in another language than the
-- store's (packages/core order-kernel/buyer-text.ts). Null on every line sold before.
ALTER TABLE `order_items` ADD `buyer_text` text;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (276, '0276_order_line_buyer_text', '649099c9911173f342d6330b5c2b4a6f36e8c89d58333ab14affd051780dcde3');

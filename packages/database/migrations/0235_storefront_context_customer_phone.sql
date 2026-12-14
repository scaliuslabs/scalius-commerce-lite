-- A buyer agent's storefront context keeps the buyer's phone it gave
-- discount.apply (E.164), so checkout.quote and checkout.validate check a
-- once-per-customer code without it again. It is kept only with the codes:
-- a cart edit, a discount removal, close, expiry, the order and the buyer's
-- erasure clear it. Existing rows start without one.
ALTER TABLE `agent_storefront_contexts` ADD `customer_phone` text CONSTRAINT `agent_storefront_contexts_customer_phone_shape` CHECK (`customer_phone` IS NULL OR length(`customer_phone`) BETWEEN 7 AND 16);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (235, '0235_storefront_context_customer_phone', '775698cb3c4ece72c8edc49b9e4161921edcb3ac57b1cc9fce4cca724adc377e');

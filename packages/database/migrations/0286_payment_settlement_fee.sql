-- What a payment provider said it kept of a payment (packages/shared money-chain.ts), in the settlement's currency.
-- Null on every payment before it: nobody said. A fee told after the payment landed is news of the payment
-- (`payment.updated`), as its status is.
ALTER TABLE `order_payments` ADD `settlement_fee_minor` integer;
--> statement-breakpoint
DROP TRIGGER `evt_payments_update`;
--> statement-breakpoint
CREATE TRIGGER `evt_payments_update` AFTER UPDATE ON `order_payments`
WHEN (OLD.`status` IS NOT NEW.`status` OR OLD.`settlement_fee_minor` IS NOT NEW.`settlement_fee_minor`) AND EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'payment.*', 'payment.updated'))
BEGIN
  INSERT INTO `event_outbox` (`id`, `topic`, `resource_type`, `resource_id`, `data`) VALUES ('evt_' || CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) || lower(hex(randomblob(6))), 'payment.updated', 'payment', NEW.`id`, json_object('paymentId', NEW.`id`, 'orderId', NEW.`order_id`, 'provider', NEW.`payment_method`, 'previousStatus', OLD.`status`, 'status', NEW.`status`));
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (286, '0286_payment_settlement_fee', '0c250b5c2da445960e3aae2f74d28e180a262db610620ae0c77c7d00c30af83e');

-- A cancelled order is never announced paid: money that comes for it too late goes back by itself,
-- and an app that delivers on order.paid would have delivered it.
DROP TRIGGER `evt_orders_paid`;
--> statement-breakpoint
CREATE TRIGGER `evt_orders_paid` AFTER UPDATE ON `orders`
WHEN (NEW.`payment_status` = 'paid' AND OLD.`payment_status` IS NOT 'paid' AND NEW.`status` NOT IN ('incomplete', 'cancelled')) AND EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'order.*', 'order.paid'))
BEGIN
  INSERT INTO `event_outbox` (`id`, `topic`, `resource_type`, `resource_id`, `data`) VALUES ('evt_' || CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) || lower(hex(randomblob(6))), 'order.paid', 'order', NEW.`id`, json_object('orderId', NEW.`id`, 'previousPaymentStatus', OLD.`payment_status`, 'paymentStatus', NEW.`payment_status`));
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (254, '0254_order_paid_never_cancelled', '3181efe5c9134bc1d74cc9fa9f698c546fdf03183d8f6014d7af2cba192a9f02');

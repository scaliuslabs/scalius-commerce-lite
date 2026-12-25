-- See ../0266_unpaid_cancels_put_away.sql.
UPDATE orders SET deleted_at = updated_at
WHERE status = 'cancelled' AND deleted_at IS NULL
	AND EXISTS (SELECT 1 FROM order_events AS line WHERE line.order_id = orders.id AND line.kind = 'status_changed'
		AND line.data LIKE '%"from":"incomplete","to":"cancelled"%')
	AND NOT EXISTS (SELECT 1 FROM order_payments AS late WHERE late.order_id = orders.id AND late.metadata LIKE '%"latePayment"%');
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (266, '0266_unpaid_cancels_put_away', 'b121c97b7754be7f7f2c2f929a3414121668004f6e6995408747336169af25e2');

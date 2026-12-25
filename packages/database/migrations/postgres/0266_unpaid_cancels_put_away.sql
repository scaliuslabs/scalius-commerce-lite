-- See ../0266_unpaid_cancels_put_away.sql.
UPDATE orders SET deleted_at = updated_at
WHERE status = 'cancelled' AND deleted_at IS NULL AND paid_amount_minor = 0
	AND EXISTS (SELECT 1 FROM order_events AS line WHERE line.order_id = orders.id AND line.kind = 'status_changed'
		AND line.data LIKE '%"from":"incomplete","to":"cancelled"%')
	AND NOT EXISTS (SELECT 1 FROM order_payments AS late WHERE late.order_id = orders.id AND late.metadata LIKE '%"latePayment"%');
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (266, '0266_unpaid_cancels_put_away', '026b94f513d23b3b895b911fefcf6de2836d822272b7a0ce889b9d4837274eef');

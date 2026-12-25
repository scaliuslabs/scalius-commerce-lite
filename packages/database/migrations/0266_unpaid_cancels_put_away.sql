-- An online checkout that staff cancelled before it was paid counted as an order of its buyer and as a
-- cancelled sale. The cleanup always put such a checkout away; staff's cancel does now, and this does it for
-- the ones before, by the timeline line of that very move. One the store holds money on stays in view.
-- rewrites orders: one row per unpaid checkout staff cancelled
UPDATE orders SET deleted_at = updated_at
WHERE status = 'cancelled' AND deleted_at IS NULL AND paid_amount_minor = 0
	AND EXISTS (SELECT 1 FROM order_events AS line WHERE line.order_id = orders.id AND line.kind = 'status_changed'
		AND line.data LIKE '%"from":"incomplete","to":"cancelled"%')
	AND NOT EXISTS (SELECT 1 FROM order_payments AS late WHERE late.order_id = orders.id AND late.metadata LIKE '%"latePayment"%');
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (266, '0266_unpaid_cancels_put_away', '026b94f513d23b3b895b911fefcf6de2836d822272b7a0ce889b9d4837274eef');

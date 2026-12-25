-- See ../0242_approval_waits_longer.sql. PostgreSQL alters the constraint in place.
ALTER TABLE "agent_browser_handoffs" DROP CONSTRAINT "agent_browser_handoffs_expiry";
--> statement-breakpoint
ALTER TABLE "agent_browser_handoffs" ADD CONSTRAINT "agent_browser_handoffs_expiry" CHECK("agent_browser_handoffs"."expires_at" > "agent_browser_handoffs"."created_at" AND "agent_browser_handoffs"."expires_at" <= "agent_browser_handoffs"."created_at" + CASE WHEN substr("agent_browser_handoffs"."operation_id", 1, 9) = 'approval:' THEN 1800 ELSE 300 END);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (242, '0242_approval_waits_longer', 'b6196dcd25209327199dbe4c90cc64f66a0c8bac64eb496020a94712a520de76');

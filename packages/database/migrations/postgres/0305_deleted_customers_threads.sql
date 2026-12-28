-- A customer without orders can be deleted for good, and what they wrote to the store goes with them. A thread needs an
-- order or a customer (conversations_owner_present), so it cannot outlive its only owner, and its triggers refused to
-- let it go. They now let the thread of a customer in trash go, when no order holds it; every other one stays a record.
DROP TRIGGER IF EXISTS "conversation_messages_delete_blocked";
--> statement-breakpoint
CREATE TRIGGER "conversation_messages_delete_blocked"
BEFORE DELETE ON "conversation_messages"
WHEN NOT EXISTS (SELECT 1 FROM "conversations" AS c INNER JOIN "customers" AS p ON p."id" = c."customer_id" WHERE c."id" = OLD."conversation_id" AND c."order_id" IS NULL AND p."deleted_at" IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'conversation messages are append-only');
END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "conversations_delete_blocked";
--> statement-breakpoint
CREATE TRIGGER "conversations_delete_blocked"
BEFORE DELETE ON "conversations"
WHEN OLD."order_id" IS NOT NULL OR NOT EXISTS (SELECT 1 FROM "customers" AS p WHERE p."id" = OLD."customer_id" AND p."deleted_at" IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'conversations are durable records');
END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "conversation_attachments_delete_guard";
--> statement-breakpoint
CREATE TRIGGER "conversation_attachments_delete_guard"
BEFORE DELETE ON "conversation_attachments"
WHEN OLD."message_id" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "conversations" AS c INNER JOIN "customers" AS p ON p."id" = c."customer_id" WHERE c."id" = OLD."conversation_id" AND c."order_id" IS NULL AND p."deleted_at" IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'attached attachments are part of the conversation record');
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (305, '0305_deleted_customers_threads', '1deb0c503bc6f27ea4e7ebc46af95527b16f593d2e921c04b3872d0c45fb4ba3');

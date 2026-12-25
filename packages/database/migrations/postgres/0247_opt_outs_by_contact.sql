-- See ../0247_opt_outs_by_contact.sql.
ALTER TABLE "customer_marketing_consents" ADD COLUMN "opt_out_covers_address" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
DELETE FROM "customer_marketing_consents" WHERE "state" = 'unsubscribed' AND "source" = 'unsubmitted_checkout';
--> statement-breakpoint
UPDATE "customer_marketing_consents" SET "opt_out_covers_address" = 1 WHERE "state" = 'unsubscribed' AND ("source" IN ('link', 'admin') OR ("source" = 'account' AND EXISTS (SELECT 1 FROM "customers" WHERE "customers"."id" = "customer_marketing_consents"."customer_id"
    AND "customers"."account_claimed_at" IS NOT NULL
    AND CASE WHEN "customer_marketing_consents"."channel" = 'email' THEN "customers"."email_verified_at" IS NOT NULL AND lower(trim("customers"."email")) = "customer_marketing_consents"."contact"
      ELSE "customers"."phone_verified_at" IS NOT NULL AND "customers"."phone" = "customer_marketing_consents"."contact" END)));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."customer_marketing_consents_audit_upd_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((OLD."state" IS DISTINCT FROM NEW."state" OR OLD."contact" IS DISTINCT FROM NEW."contact"
    OR NEW."opt_out_covers_address" > OLD."opt_out_covers_address"), false) THEN
    RETURN NEW;
  END IF;
  INSERT INTO "customer_marketing_consent_events" ("id", "customer_id", "channel", "previous_state", "state", "source", "actor", "actor_id", "note", "contact", "consent_text_version", "consent_text") VALUES ('mce_' || NEW."customer_id" || '_' || NEW."channel" || '_' || ((SELECT count(*) FROM "customer_marketing_consent_events" WHERE "customer_id" = NEW."customer_id" AND "channel" = NEW."channel") + 1), NEW."customer_id", NEW."channel", OLD."state", NEW."state", NEW."source", NEW."actor", NEW."actor_id", NEW."note", NEW."contact", NEW."consent_text_version", NEW."consent_text");
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE INDEX "customer_marketing_consents_contact_idx" ON "customer_marketing_consents" ("contact","channel");
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (247, '0247_opt_outs_by_contact', '05f70614de1b9c4466d9bf777d436524c33db3906cd77e8549da8316fcfdc3fc');

-- See ../0280_opt_outs_by_contact.sql.
CREATE TABLE "marketing_opt_outs" (
	"contact" text NOT NULL,
	"channel" text NOT NULL,
	"source" text NOT NULL,
	"created_at" bigint DEFAULT (cast(strftime('%s','now') as bigint)) NOT NULL,
	PRIMARY KEY("contact", "channel"),
	CONSTRAINT "marketing_opt_outs_channel_check" CHECK("marketing_opt_outs"."channel" IN ('email', 'sms', 'whatsapp', 'push')),
	CONSTRAINT "marketing_opt_outs_source_check" CHECK("marketing_opt_outs"."source" IN ('checkout', 'account', 'newsletter', 'admin', 'import', 'plugin', 'link', 'unsubmitted_checkout')),
	CONSTRAINT "marketing_opt_outs_contact_length" CHECK(length("marketing_opt_outs"."contact") BETWEEN 3 AND 320)
);
--> statement-breakpoint
DELETE FROM "customer_marketing_consents" WHERE "state" = 'unsubscribed' AND "source" = 'unsubmitted_checkout';
--> statement-breakpoint
CREATE INDEX "customer_marketing_consents_contact_idx" ON "customer_marketing_consents" ("contact","channel");
--> statement-breakpoint
INSERT INTO "marketing_opt_outs" ("contact", "channel", "source", "created_at")
SELECT "contact", "channel", max(CASE WHEN "ends_no" = 1 THEN "source" END), max(CASE WHEN "ends_no" = 1 THEN "created_at" END)
FROM (SELECT "contact", "channel", "created_at", max(CASE WHEN "said_no" = 1 THEN "source" END) AS "source", max("said_yes") AS "said_yes",
    CASE WHEN max(CASE WHEN "said_no" = 1 THEN "line" END) > coalesce(max(CASE WHEN "said_yes" = 1 THEN "line" END), 0) THEN 1 ELSE 0 END AS "ends_no"
  FROM (SELECT "log"."contact", "log"."channel", "log"."customer_id", "log"."source", "log"."created_at",
      CAST(substr("log"."id", length(rtrim("log"."id", '0123456789')) + 1) AS integer) AS "line",
      CASE WHEN "log"."state" = 'unsubscribed' AND ("log"."source" IN ('link', 'admin') OR ("log"."source" = 'account' AND ("log"."proved" = 1 OR "log"."moved" = 1))) THEN 1 ELSE 0 END AS "said_no",
      CASE WHEN "log"."state" = 'subscribed' AND "log"."actor" = 'buyer' AND ("log"."previous_state" = 'pending' OR ("log"."source" = 'account' AND "log"."proved" = 1)) THEN 1 ELSE 0 END AS "said_yes"
    FROM (SELECT "customer_marketing_consent_events".*, CASE WHEN "customers"."account_claimed_at" IS NULL THEN 0
        WHEN "customer_marketing_consent_events"."channel" = 'push' THEN 1
        WHEN "customer_marketing_consent_events"."channel" = 'email' AND "customers"."email_verified_at" IS NOT NULL AND lower(trim("customers"."email")) = "customer_marketing_consent_events"."contact" THEN 1
        WHEN "customer_marketing_consent_events"."channel" IN ('sms', 'whatsapp') AND "customers"."phone_verified_at" IS NOT NULL AND "customers"."phone" = "customer_marketing_consent_events"."contact" THEN 1
        ELSE 0 END AS "proved",
        CASE WHEN "customer_marketing_consent_events"."channel" = 'email' AND coalesce(lower(trim("customers"."email")), '') <> "customer_marketing_consent_events"."contact" THEN 1
        WHEN "customer_marketing_consent_events"."channel" IN ('sms', 'whatsapp') AND coalesce("customers"."phone", '') <> "customer_marketing_consent_events"."contact" THEN 1
        ELSE 0 END AS "moved"
      FROM "customer_marketing_consent_events" INNER JOIN "customers" ON "customers"."id" = "customer_marketing_consent_events"."customer_id") AS "log") AS "words"
  WHERE "said_no" = 1 OR "said_yes" = 1
  GROUP BY "contact", "channel", "customer_id", "created_at") AS "seconds"
GROUP BY "contact", "channel"
HAVING max(CASE WHEN "ends_no" = 1 THEN "created_at" END) >= coalesce(max(CASE WHEN "said_yes" = 1 THEN "created_at" END), 0);
--> statement-breakpoint
DELETE FROM "customer_marketing_consents" WHERE "customer_id" IN (SELECT "id" FROM "customers" WHERE "merged_into_customer_id" IS NOT NULL);
--> statement-breakpoint
UPDATE "customer_marketing_consents" SET "state" = 'unsubscribed',
  "source" = (SELECT "said_no"."source" FROM "marketing_opt_outs" AS "said_no" WHERE "said_no"."contact" = "customer_marketing_consents"."contact" AND "said_no"."channel" = "customer_marketing_consents"."channel"),
  "actor" = 'system', "actor_id" = NULL, "note" = NULL, "consent_text" = NULL, "consent_text_version" = NULL,
  "unsubscribed_at" = unixepoch(), "requested_at" = NULL, "confirmation_hash" = NULL, "updated_at" = unixepoch()
WHERE "state" <> 'unsubscribed' AND EXISTS (SELECT 1 FROM "marketing_opt_outs" AS "said_no" WHERE "said_no"."contact" = "customer_marketing_consents"."contact" AND "said_no"."channel" = "customer_marketing_consents"."channel");
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (280, '0280_opt_outs_by_contact', '7c5fe0bbcff9501e577a58c86937b96a8aaeaddd464fd6092eeb60861e789cb6');

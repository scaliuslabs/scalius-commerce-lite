-- A person's "no" belongs to the address, not to a customer record: records
-- merge, change their number and are imported again, and none of that is a yes.
-- marketing_opt_outs is the list of addresses that said no, one row per address
-- and channel, whichever record has them.
--
-- It starts with the opt-outs that came from whoever the address reaches (its
-- link, an account that proved it) or from staff, except where the same person
-- (an account that proved the address) or staff said yes later. An account that
-- only typed the address stopped itself alone. Every record still subscribed at
-- a listed address stops now, with its audit row and event. A box unticked on a
-- checkout nobody placed was no opt-out and keeps no row, and neither does a
-- record that joined an account: the account's consent stands.
-- rewrites marketing_opt_outs: one new row and its index entry per address and channel that said no, at most the opt-outs on record
-- rewrites customer_marketing_consents: one entry of the new index per consent row, at most one per customer and channel (three channels); one UPDATE, audit row and event per record still subscribed at an address that said no; the rows of unticked boxes and of merged records go
CREATE TABLE `marketing_opt_outs` (
	`contact` text NOT NULL,
	`channel` text NOT NULL,
	`source` text NOT NULL,
	`created_at` integer DEFAULT (cast(strftime('%s','now') as int)) NOT NULL,
	PRIMARY KEY(`contact`, `channel`),
	CONSTRAINT "marketing_opt_outs_channel_check" CHECK("marketing_opt_outs"."channel" IN ('email', 'sms', 'whatsapp', 'push')),
	CONSTRAINT "marketing_opt_outs_source_check" CHECK("marketing_opt_outs"."source" IN ('checkout', 'account', 'newsletter', 'admin', 'import', 'plugin', 'link', 'unsubmitted_checkout')),
	CONSTRAINT "marketing_opt_outs_contact_length" CHECK(length("marketing_opt_outs"."contact") BETWEEN 3 AND 320)
);
--> statement-breakpoint
DELETE FROM `customer_marketing_consents` WHERE `state` = 'unsubscribed' AND `source` = 'unsubmitted_checkout';
--> statement-breakpoint
CREATE INDEX `customer_marketing_consents_contact_idx` ON `customer_marketing_consents` (`contact`,`channel`);
--> statement-breakpoint
INSERT INTO `marketing_opt_outs` (`contact`, `channel`, `source`, `created_at`)
SELECT `contact`, `channel`, max(`source`), max(coalesce(`unsubscribed_at`, `updated_at`)) FROM `customer_marketing_consents`
WHERE `state` = 'unsubscribed' AND `channel` <> 'push' AND (`source` IN ('link', 'admin') OR (`source` = 'account' AND EXISTS (SELECT 1 FROM `customers` WHERE `customers`.`id` = `customer_marketing_consents`.`customer_id`
    AND `customers`.`account_claimed_at` IS NOT NULL
    AND CASE WHEN `customer_marketing_consents`.`channel` = 'email' THEN `customers`.`email_verified_at` IS NOT NULL AND lower(trim(`customers`.`email`)) = `customer_marketing_consents`.`contact`
      ELSE `customers`.`phone_verified_at` IS NOT NULL AND `customers`.`phone` = `customer_marketing_consents`.`contact` END)))
GROUP BY `contact`, `channel`;
--> statement-breakpoint
DELETE FROM `marketing_opt_outs` WHERE EXISTS (SELECT 1 FROM `customer_marketing_consents` AS `said_yes` INNER JOIN `customers` ON `customers`.`id` = `said_yes`.`customer_id`
  WHERE `said_yes`.`contact` = `marketing_opt_outs`.`contact` AND `said_yes`.`channel` = `marketing_opt_outs`.`channel`
    AND `said_yes`.`state` = 'subscribed' AND `said_yes`.`subscribed_at` > `marketing_opt_outs`.`created_at`
    AND (`said_yes`.`source` = 'admin' OR (`said_yes`.`source` = 'account' AND `customers`.`account_claimed_at` IS NOT NULL
      AND CASE WHEN `said_yes`.`channel` = 'email' THEN `customers`.`email_verified_at` IS NOT NULL AND lower(trim(`customers`.`email`)) = `said_yes`.`contact`
        ELSE `customers`.`phone_verified_at` IS NOT NULL AND `customers`.`phone` = `said_yes`.`contact` END)));
--> statement-breakpoint
DELETE FROM `customer_marketing_consents` WHERE `customer_id` IN (SELECT `id` FROM `customers` WHERE `merged_into_customer_id` IS NOT NULL);
--> statement-breakpoint
UPDATE `customer_marketing_consents` SET `state` = 'unsubscribed',
  `source` = (SELECT `said_no`.`source` FROM `marketing_opt_outs` AS `said_no` WHERE `said_no`.`contact` = `customer_marketing_consents`.`contact` AND `said_no`.`channel` = `customer_marketing_consents`.`channel`),
  `actor` = 'system', `actor_id` = NULL, `note` = NULL, `consent_text` = NULL, `consent_text_version` = NULL,
  `unsubscribed_at` = unixepoch(), `requested_at` = NULL, `confirmation_hash` = NULL, `updated_at` = unixepoch()
WHERE `state` <> 'unsubscribed' AND EXISTS (SELECT 1 FROM `marketing_opt_outs` AS `said_no` WHERE `said_no`.`contact` = `customer_marketing_consents`.`contact` AND `said_no`.`channel` = `customer_marketing_consents`.`channel`);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (266, '0266_opt_outs_by_contact', 'd01b1024722e6a3a2178ba4b9be7990e950bfa320b03429f5baae99a9f98588f');

-- A person's "no" belongs to the address, not to a customer record: records
-- merge, change their number and are imported again, and none of that is a yes.
-- marketing_opt_outs is the list of addresses that said no, one row per address
-- and channel, whichever record has them.
--
-- It is read from the consent log, not from today's rows: until now a form, a
-- file or staff could write a yes over somebody's no. An address stands on the
-- list when its last proven word was a no. A no is proven by its link, by an
-- account that proved the address, or by staff; a yes after it only by the
-- person: the link in the confirmation mail, or such an account. (One consent
-- line a second counts by its number in the log.) Every record still subscribed
-- at a listed address stops now, with its audit row and event. A box unticked
-- on a checkout nobody placed was no opt-out and keeps no row, and neither does
-- a record that joined an account: the account's consent stands.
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
SELECT `contact`, `channel`, max(CASE WHEN `said_no` = 1 THEN `source` END), max(CASE WHEN `said_no` = 1 THEN `created_at` END)
FROM (SELECT `log`.`contact`, `log`.`channel`, `log`.`source`, `log`.`created_at`,
    `log`.`created_at` * 1000000 + CAST(substr(`log`.`id`, length(rtrim(`log`.`id`, '0123456789')) + 1) AS integer) AS `moment`,
    CASE WHEN `log`.`state` = 'unsubscribed' AND (`log`.`source` IN ('link', 'admin') OR (`log`.`source` = 'account' AND `log`.`proved` = 1)) THEN 1 ELSE 0 END AS `said_no`,
    CASE WHEN `log`.`state` = 'subscribed' AND (`log`.`previous_state` = 'pending' OR (`log`.`source` = 'account' AND `log`.`proved` = 1)) THEN 1 ELSE 0 END AS `said_yes`
  FROM (SELECT `customer_marketing_consent_events`.*, CASE WHEN `customers`.`account_claimed_at` IS NULL THEN 0
      WHEN `customer_marketing_consent_events`.`channel` = 'push' THEN 1
      WHEN `customer_marketing_consent_events`.`channel` = 'email' AND `customers`.`email_verified_at` IS NOT NULL AND lower(trim(`customers`.`email`)) = `customer_marketing_consent_events`.`contact` THEN 1
      WHEN `customer_marketing_consent_events`.`channel` IN ('sms', 'whatsapp') AND `customers`.`phone_verified_at` IS NOT NULL AND `customers`.`phone` = `customer_marketing_consent_events`.`contact` THEN 1
      ELSE 0 END AS `proved`
    FROM `customer_marketing_consent_events` INNER JOIN `customers` ON `customers`.`id` = `customer_marketing_consent_events`.`customer_id`) AS `log`) AS `words`
WHERE `said_no` = 1 OR `said_yes` = 1
GROUP BY `contact`, `channel`
HAVING max(CASE WHEN `said_no` = 1 THEN `moment` END) > coalesce(max(CASE WHEN `said_yes` = 1 THEN `moment` END), 0);
--> statement-breakpoint
DELETE FROM `customer_marketing_consents` WHERE `customer_id` IN (SELECT `id` FROM `customers` WHERE `merged_into_customer_id` IS NOT NULL);
--> statement-breakpoint
UPDATE `customer_marketing_consents` SET `state` = 'unsubscribed',
  `source` = (SELECT `said_no`.`source` FROM `marketing_opt_outs` AS `said_no` WHERE `said_no`.`contact` = `customer_marketing_consents`.`contact` AND `said_no`.`channel` = `customer_marketing_consents`.`channel`),
  `actor` = 'system', `actor_id` = NULL, `note` = NULL, `consent_text` = NULL, `consent_text_version` = NULL,
  `unsubscribed_at` = unixepoch(), `requested_at` = NULL, `confirmation_hash` = NULL, `updated_at` = unixepoch()
WHERE `state` <> 'unsubscribed' AND EXISTS (SELECT 1 FROM `marketing_opt_outs` AS `said_no` WHERE `said_no`.`contact` = `customer_marketing_consents`.`contact` AND `said_no`.`channel` = `customer_marketing_consents`.`channel`);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (276, '0276_opt_outs_by_contact', 'f9a19e2ca9be36ba2e833ec2e4636a2320bf1b574a16c427abbc2e83076ac8c4');

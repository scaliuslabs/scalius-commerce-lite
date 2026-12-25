-- An opt-out covers an address on every record that carries it. A newsletter
-- form and a customer import read whether an address opted out before they
-- subscribe it, and an unsubscribe link finds its address's rows, by this index.
--
-- opt_out_covers_address: only an opt-out by whoever the address reaches, or by
-- staff, holds for the address on every record; an account that only typed it
-- stops itself. Such an opt-out may be followed by the person's own, which the
-- log then records too. A box unticked on a checkout nobody placed is no
-- opt-out and keeps no row any more.
-- rewrites customer_marketing_consents: one entry of the new index per consent row, at most one per customer and channel (three channels); one UPDATE per opt-out that covers its address; the rows of unticked boxes go
ALTER TABLE `customer_marketing_consents` ADD COLUMN `opt_out_covers_address` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
DELETE FROM `customer_marketing_consents` WHERE `state` = 'unsubscribed' AND `source` = 'unsubmitted_checkout';
--> statement-breakpoint
UPDATE `customer_marketing_consents` SET `opt_out_covers_address` = 1 WHERE `state` = 'unsubscribed' AND (`source` IN ('link', 'admin') OR (`source` = 'account' AND EXISTS (SELECT 1 FROM `customers` WHERE `customers`.`id` = `customer_marketing_consents`.`customer_id`
    AND `customers`.`account_claimed_at` IS NOT NULL
    AND CASE WHEN `customer_marketing_consents`.`channel` = 'email' THEN `customers`.`email_verified_at` IS NOT NULL AND lower(trim(`customers`.`email`)) = `customer_marketing_consents`.`contact`
      ELSE `customers`.`phone_verified_at` IS NOT NULL AND `customers`.`phone` = `customer_marketing_consents`.`contact` END)));
--> statement-breakpoint
DROP TRIGGER `customer_marketing_consents_audit_upd`;
--> statement-breakpoint
CREATE TRIGGER `customer_marketing_consents_audit_upd` AFTER UPDATE ON `customer_marketing_consents`
WHEN OLD.`state` IS NOT NEW.`state` OR OLD.`contact` IS NOT NEW.`contact`
  OR NEW.`opt_out_covers_address` > OLD.`opt_out_covers_address`
BEGIN
  INSERT INTO `customer_marketing_consent_events` (`id`, `customer_id`, `channel`, `previous_state`, `state`, `source`, `actor`, `actor_id`, `note`, `contact`, `consent_text_version`, `consent_text`) VALUES ('mce_' || NEW.`customer_id` || '_' || NEW.`channel` || '_' || ((SELECT count(*) FROM `customer_marketing_consent_events` WHERE `customer_id` = NEW.`customer_id` AND `channel` = NEW.`channel`) + 1), NEW.`customer_id`, NEW.`channel`, OLD.`state`, NEW.`state`, NEW.`source`, NEW.`actor`, NEW.`actor_id`, NEW.`note`, NEW.`contact`, NEW.`consent_text_version`, NEW.`consent_text`);
END;
--> statement-breakpoint
CREATE INDEX `customer_marketing_consents_contact_idx` ON `customer_marketing_consents` (`contact`,`channel`);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (263, '0263_opt_outs_by_contact', '05f70614de1b9c4466d9bf777d436524c33db3906cd77e8549da8316fcfdc3fc');

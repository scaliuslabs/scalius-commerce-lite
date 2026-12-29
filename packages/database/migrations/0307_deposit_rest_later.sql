-- How the rest of a deposit is paid: `later` after a deposit an app asked for (its checkout.deposit answer), so no
-- courier is ever told to collect it. Null is the store's own advance, whose rest is cash at the door.
ALTER TABLE `payment_plans` ADD `rest` text;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (307, '0307_deposit_rest_later', 'e65e58baccd3a2115b9433df99834a2089a60bdd56db84b93316f82e7cc4115f');
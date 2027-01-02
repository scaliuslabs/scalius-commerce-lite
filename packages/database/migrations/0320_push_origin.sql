-- The address a browser turned notifications on at. Empty where it is not known: those are sent to as before.
ALTER TABLE `push_subscriptions` ADD `origin` text;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (320, '0320_push_origin', 'dad6fb7e4023f2376dad862e6db0955c4e522ce64ca8e6eab97b7305fc7c5be3');

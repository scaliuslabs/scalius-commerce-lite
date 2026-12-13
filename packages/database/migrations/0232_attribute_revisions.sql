-- Product attributes as stable app resources: an attribute, a value of its
-- vocabulary and an attribute group each carry a revision that advances with
-- every change (the `expectedRevision` a write takes), and a category carries
-- one for its own attribute set, apart from its own revision, so a set change
-- never refuses an edit of the category's page.
ALTER TABLE `attribute_groups` ADD `revision` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE `attribute_values` ADD `revision` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE `categories` ADD `attribute_set_revision` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE `product_attributes` ADD `revision` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (232, '0232_attribute_revisions', '7b3fe4deace069b01904910cadb8d6d1c2a8c248e0644fe892547be353b61c6a');

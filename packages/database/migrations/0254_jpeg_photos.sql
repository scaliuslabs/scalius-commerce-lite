-- A photo may be a JPEG: no browser on an iPhone can make WebP. SQLite cannot
-- change the CHECK that allows only WebP, and a rebuild would write every photo's
-- row and its index entries again. So the old column steps aside under a name
-- that says so, and a new `media_type` takes its place: its default is what every
-- stored photo is, so no row is written. The attach guard is made again to watch the
-- new column.
DROP TRIGGER `conversation_attachments_attach_guard`;
--> statement-breakpoint
ALTER TABLE `conversation_attachments` RENAME COLUMN `media_type` TO `_old_media_type`;
--> statement-breakpoint
ALTER TABLE `conversation_attachments` ADD `media_type` text DEFAULT 'image/webp' NOT NULL
  CONSTRAINT "conversation_attachments_photo_type_check" CHECK(`media_type` IN ('image/webp', 'image/jpeg'));
--> statement-breakpoint
CREATE TRIGGER `conversation_attachments_attach_guard`
BEFORE UPDATE ON `conversation_attachments`
WHEN OLD.`message_id` IS NOT NULL
  OR NEW.`message_id` IS NULL
  OR NEW.`id` IS NOT OLD.`id`
  OR NEW.`conversation_id` IS NOT OLD.`conversation_id`
  OR NEW.`uploader_type` IS NOT OLD.`uploader_type`
  OR NEW.`uploader_ref` IS NOT OLD.`uploader_ref`
  OR NEW.`r2_key` IS NOT OLD.`r2_key`
  OR NEW.`media_type` IS NOT OLD.`media_type`
  OR NEW.`size_bytes` IS NOT OLD.`size_bytes`
  OR NEW.`sha256` IS NOT OLD.`sha256`
  OR NOT EXISTS (
    SELECT 1 FROM `conversation_messages` AS m
    WHERE m.`id` = NEW.`message_id` AND m.`conversation_id` = NEW.`conversation_id`
  )
  OR (
    SELECT count(*) FROM `conversation_attachments` AS a WHERE a.`message_id` = NEW.`message_id`
  ) >= 3
BEGIN
  SELECT RAISE(ABORT, 'attachment attaches once to a message of its conversation, at most three per message');
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (254, '0254_jpeg_photos', '9385a6f9e7237f0320d44229c82f047da3ae105272292e45750642b3f4888d5b');

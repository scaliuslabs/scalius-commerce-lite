-- See ../0250_jpeg_photos.sql. The attach guard's function reads the column by
-- its name, so it watches the new one as it stands.
ALTER TABLE "conversation_attachments" RENAME COLUMN "media_type" TO "_old_media_type";
--> statement-breakpoint
ALTER TABLE "conversation_attachments" ADD COLUMN "media_type" text DEFAULT 'image/webp' NOT NULL
  CONSTRAINT "conversation_attachments_photo_type_check" CHECK ("media_type" IN ('image/webp', 'image/jpeg'));
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (250, '0250_jpeg_photos', '9385a6f9e7237f0320d44229c82f047da3ae105272292e45750642b3f4888d5b');

-- A batch can hold the cache clock (holdCacheClock): every dependency key it
-- changes takes one value, written once. Until now each row's trigger moved
-- the clock, so the next row's trigger wrote the shared keys again:
-- unpublishing 90 products wrote 1,530 clock and key rows for 98 keys.
-- - cache_clock.held is 1 only inside such a batch, which moves the clock itself.
-- - The two clock triggers leave a held clock alone.
-- - cache_dep_same_seq skips a key that already has the value.
-- PostgreSQL gives a transaction one value by itself; it only gets the column.
ALTER TABLE "cache_clock" ADD COLUMN "held" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (262, '0262_held_cache_clock', '1f4fc177b32581e18d8d5ce7af83d1bd7a13a11eab0de0002d95441bc4274988');

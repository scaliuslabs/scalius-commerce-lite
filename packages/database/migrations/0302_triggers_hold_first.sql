-- PostgreSQL only. Its writes no longer start again when an unrelated order
-- commits first; most wait for the row they share. A trigger that asks or counts
-- over rows it does not write now holds, first, the row both sides meet on
-- (packages/database/src/postgres-trigger-holds.ts says which and why), and a
-- change of the event subscriptions no longer locks their table.
-- A large statement that seldom has something to do is planned only when it has
-- (packages/database/src/postgres-when-needed.ts).
-- D1 and Turso run one write at a time: nothing changes here.
SELECT 1;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (302, '0302_triggers_hold_first', '5f42cdd2fc84d29a9fd504eb7c7c06a36fc6e8ec87186aeee939318e30246d8c');

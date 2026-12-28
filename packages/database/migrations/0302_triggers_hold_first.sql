-- PostgreSQL only. Its writes no longer start again when an unrelated order
-- commits first; most wait for the row they share. A trigger that asks or counts
-- over rows it does not write now holds, first, the row both sides meet on
-- (packages/database/src/postgres-trigger-holds.ts says which and why), and a
-- change of the event subscriptions no longer locks their table.
-- D1 and Turso run one write at a time: nothing changes here.
SELECT 1;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (302, '0302_triggers_hold_first', 'a352445ce161d4188decfec68caa0fe7ca65336b7d73e08a62afe170a5a12fbc');

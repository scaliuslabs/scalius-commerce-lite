import type { MiddlewareHandler } from "hono";
import type { Database } from "@scalius/database/client";
import { runWithReadObserver, type ReadObserver } from "@scalius/database/read-observer";
import type { RealtimeTopic } from "@scalius/shared/realtime";
import { EVENT_SOURCE_TABLES } from "../events/source-tables";
import { REALTIME_ACCESS_TABLES, REALTIME_TABLE_TOPICS } from "../realtime/tables";

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
export const WRITE_STATEMENT = /^\s*(?:WITH\b[\s\S]*?\b)?(?:INSERT|UPDATE(?:\s+OR\s+\w+)?|DELETE|REPLACE)\b/i;
/** The tables a statement writes, not those a guard or a subquery of it reads. */
const WRITE_TARGET = /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+["`]?(\w+)/gi;
const OBSERVED_TABLES: ReadonlySet<string> = new Set([...EVENT_SOURCE_TABLES, ...Object.keys(REALTIME_TABLE_TOPICS), ...REALTIME_ACCESS_TABLES]);

/**
 * The scheduled run keeps its place, and the search index its write budget, in
 * `settings` rows of the category `maintenance`: no screen reads them, and a
 * notice each minute would refetch every open dashboard's settings.
 */
const isBookkeeping = (table: string, sql: string, params: readonly unknown[]) =>
  table === "settings" && (params.includes("maintenance") || sql.includes("'maintenance'"));

/**
 * Notes whether a request (or a background run) wrote a table that fires event
 * triggers, which realtime topics its writes touched (including tables
 * whose events have no subscriber) and whether it changed staff access. The database transports report each statement's tables; for the
 * observed tables they also hand over the SQL, so only writes count, and only
 * a table the statement writes names its topic.
 */
export function createEventWriteObserver(): ReadObserver & {
  readonly wrote: boolean;
  readonly accessChanged: boolean;
  readonly realtimeTopics: ReadonlySet<RealtimeTopic>;
} {
  let wrote = false;
  let accessChanged = false;
  const realtimeTopics = new Set<RealtimeTopic>();
  return {
    get wrote() {
      return wrote;
    },
    get accessChanged() {
      return accessChanged;
    },
    realtimeTopics,
    valueTables: OBSERVED_TABLES,
    observeTables() {},
    observeBoundStatement(tables, sql, params) {
      if (!WRITE_STATEMENT.test(sql)) return;
      for (const table of tables) {
        if (EVENT_SOURCE_TABLES.has(table)) wrote = true;
        if (REALTIME_ACCESS_TABLES.has(table)) accessChanged = true;
      }
      for (const [, target] of sql.matchAll(WRITE_TARGET)) {
        const table = target!.toLowerCase();
        if (!Object.hasOwn(REALTIME_TABLE_TOPICS, table) || isBookkeeping(table, sql, params)) continue;
        realtimeTopics.add(REALTIME_TABLE_TOPICS[table]!);
      }
    },
  };
}

/**
 * "After commit the writer dispatches" (COMMERCE-HOOKS H3) for every route at
 * once: a mutating request that wrote an evented table drains the new outbox
 * rows after its response (one indexed read when nothing is due; nothing at
 * all for requests that wrote no evented table). The scheduled drain remains
 * the at-least-once backstop. The same drain tells
 * the realtime hub what changed (one RPC, no read); a write to a realtime
 * table without events (inbox, reviews) sends only that notice. A write to a
 * role or permission table closes every dashboard socket, so open tabs read
 * their access again.
 */
export const eventDispatchMiddleware: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  if (READ_METHODS.has(c.req.method)) return next();
  const observer = createEventWriteObserver();
  await runWithReadObserver(observer, () => next());
  const topics = [...observer.realtimeTopics];
  if (!observer.wrote && topics.length === 0 && !observer.accessChanged) return;
  let executionCtx: ExecutionContext;
  try {
    executionCtx = c.executionCtx as unknown as ExecutionContext;
  } catch {
    return; // No execution context (tests): the scheduled drain dispatches.
  }
  const waitUntil = (promise: Promise<unknown>) => executionCtx.waitUntil(promise);
  const env = c.env;
  if (observer.accessChanged) {
    waitUntil(import("../realtime/publish").then(({ publishAccessChanged }) => publishAccessChanged(env)));
  }
  if (!observer.wrote && topics.length === 0) return;
  if (!observer.wrote) {
    waitUntil(
      import("../realtime/publish").then(({ publishRealtime, tableChanges }) => publishRealtime(env, tableChanges(topics))),
    );
    return;
  }
  const db = c.get("db") as Database | undefined;
  if (!db) return;
  waitUntil(
    import("../events/flush").then(({ flushEventsAfterWrite }) => flushEventsAfterWrite(db, env, executionCtx, { tableTopics: topics })).catch((error: unknown) => {
      console.warn("[events] Post-write drain failed; the scheduled drain retries:", error instanceof Error ? error.message : "unknown error");
    }),
  );
};

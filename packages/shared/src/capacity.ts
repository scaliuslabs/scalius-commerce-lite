/**
 * How much one run and one day of this store may do.
 *
 * - `HOST_FACTS` and `DATABASE_FACTS`: what a host, and the store's database, allow at a capacity, each number with its
 *   source. When a vendor changes one, one number changes. `factsOf` puts one of each together.
 * - `LIMITS`: what every limit means and costs. A limit's value is the most the facts pay for, between its floor and
 *   its ceiling; nothing here is picked per capacity.
 * - `SCALIUS_LIMITS`: a store's own values, checked against the facts (`resolveLimits`).
 *
 * The deploy picks the host and capacity (`--host`, `--capacity`, scripts/capacity.mjs) and writes them as the build
 * constants `__SCALIUS_HOST__` and `__SCALIUS_CAPACITY__`; without them the store is `small` on Cloudflare. Each entrance
 * of the Worker says which database it is bound to (`limitsOf`), and its work keeps that. Code reads `storeLimits()` per call and never branches on a
 * capacity, host or database name. `pnpm limits` prints everything; docs/HOSTING.md explains it.
 */

export const CAPACITIES = ["small", "standard"] as const;
/** `small`: a host that limits each run tightly. `standard`: normal hosting. */
export type Capacity = (typeof CAPACITIES)[number];

const NO_LIMIT = Number.POSITIVE_INFINITY;
const KIB = 1024;
const MIB = 1024 * KIB;

// ── Facts ────────────────────────────────────────────────────────────────

/** A run is one request, one scheduled run or one background job, with the work it does after its answer. */
interface HostFacts {
  readonly cpuMsPerRun: number;
  /** Requests to services outside the host. */
  readonly outsideCallsPerRun: number;
  /** Calls to the host's own services (storage, cache, other Workers). */
  readonly hostCallsPerRun: number;
  readonly memoryBytes: number;
  readonly requestsPerDay: number;
  readonly shortestScheduleMinutes: number;
  /** The CPU limit a deploy writes into the host's config; null where the host accepts none. */
  readonly cpuMsSetting: number | null;
  /** The host can load an app while the store runs. The running store asks its own bindings instead (`liveInstalls`). */
  readonly loadsApps: boolean;
}

interface DatabaseFacts {
  /** Database calls of one run; a batch is one. No limit where each call is paid as an outside request instead. */
  readonly dbCallsPerRun: number;
  /** What a database call is paid from: its own allowance, or the host's requests to outside services. */
  readonly dbCallsPaidFrom: "dbCallsPerRun" | "outsideCallsPerRun";
  readonly databaseBytes: number;
  readonly dbRowsWrittenPerDay: number;
  readonly dbRowsReadPerDay: number;
}

/** What a store may do: its host's facts and its database's. */
export type Facts = HostFacts & DatabaseFacts;

interface FactNote {
  readonly means: string;
  readonly source: string;
  readonly checked: string;
}

const WORKERS_LIMITS = "https://developers.cloudflare.com/workers/platform/limits/";
const D1_LIMITS = "https://developers.cloudflare.com/d1/platform/limits/";
const D1_PRICES = "https://developers.cloudflare.com/d1/platform/pricing/";
const TURSO_PRICES = "https://turso.tech/pricing";
const POSTGRES_LIMITS = "https://www.postgresql.org/docs/current/limits.html";
const CHECKED = "2026-12-25";
const note = (means: string, source: string): FactNote => ({ means, source, checked: CHECKED });

export const HOST_FACT_NOTES: Readonly<Record<keyof HostFacts, FactNote>> = /* @__PURE__ */ (() => ({
  cpuMsPerRun: note("CPU time (ms) of one run", WORKERS_LIMITS),
  outsideCallsPerRun: note("requests one run makes to outside services", WORKERS_LIMITS),
  hostCallsPerRun: note("calls one run makes to the host's own services", WORKERS_LIMITS),
  memoryBytes: note("memory of one running copy", WORKERS_LIMITS),
  requestsPerDay: note("requests a day, for the whole account", WORKERS_LIMITS),
  shortestScheduleMinutes: note("shortest time between two scheduled runs", "https://developers.cloudflare.com/workers/configuration/cron-triggers/"),
  cpuMsSetting: note("CPU limit the deploy writes into the config", WORKERS_LIMITS),
  loadsApps: note("the host can load an app while the store runs", "https://developers.cloudflare.com/dynamic-workers/pricing/"),
}))();

const CALLS = "database calls of one run (a batch is one)";
const PAID_FROM = "what a database call counts against";
const BYTES = "largest database";
const WRITTEN = "rows written a day";
const READ = "rows read a day";

/** The same facts mean different things to each database, so each has its own notes. */
export const DATABASE_FACT_NOTES: Readonly<Record<StoreDatabase, Readonly<Record<keyof DatabaseFacts, FactNote>>>> = /* @__PURE__ */ (() => ({
  d1: {
    dbCallsPerRun: note(`${CALLS}; held below the published 1,000 (small) and 10,000 (above) until scripts/probe-db-calls.mjs proves them on a real account`, D1_LIMITS),
    dbCallsPaidFrom: note(PAID_FROM, D1_LIMITS),
    databaseBytes: note(`${BYTES}; writes fail past it`, D1_LIMITS),
    dbRowsWrittenPerDay: note(`${WRITTEN}; past it every write fails until 00:00 UTC`, D1_PRICES),
    dbRowsReadPerDay: note(`${READ}; past it every read fails until 00:00 UTC`, D1_PRICES),
  },
  turso: {
    dbCallsPerRun: note(`${CALLS}; Turso counts none, each is an HTTP request of the run`, TURSO_PRICES),
    dbCallsPaidFrom: note(PAID_FROM, WORKERS_LIMITS),
    databaseBytes: note(`${BYTES}; one allowance for every database of the account`, TURSO_PRICES),
    dbRowsWrittenPerDay: note(`${WRITTEN}: a thirtieth of the month's, one allowance for every database of the account`, TURSO_PRICES),
    dbRowsReadPerDay: note(`${READ}: a thirtieth of the month's, one allowance for every database of the account`, TURSO_PRICES),
  },
  postgres: {
    dbCallsPerRun: note(`${CALLS}; PostgreSQL counts none, each is a connection of the run`, POSTGRES_LIMITS),
    dbCallsPaidFrom: note(`${PAID_FROM}; the host's pages do not say how a connection counts, so it is taken as an outside request`, WORKERS_LIMITS),
    databaseBytes: note(`${BYTES}: PostgreSQL sets none, your server's disk does`, POSTGRES_LIMITS),
    dbRowsWrittenPerDay: note(`${WRITTEN}: PostgreSQL sets none`, POSTGRES_LIMITS),
    dbRowsReadPerDay: note(`${READ}: PostgreSQL sets none`, POSTGRES_LIMITS),
  },
}))();

/** A host has a row for each capacity. A new host is a new row here and an adapter for its services. */
export const HOST_FACTS = {
  cloudflare: {
    small: {
      cpuMsPerRun: 10,
      outsideCallsPerRun: 50,
      hostCallsPerRun: 1_000,
      memoryBytes: 128 * MIB,
      requestsPerDay: 100_000,
      shortestScheduleMinutes: 1,
      cpuMsSetting: null,
      loadsApps: false,
    },
    standard: {
      cpuMsPerRun: 30_000,
      outsideCallsPerRun: 10_000,
      hostCallsPerRun: 10_000,
      memoryBytes: 128 * MIB,
      requestsPerDay: NO_LIMIT,
      shortestScheduleMinutes: 1,
      cpuMsSetting: 30_000,
      loadsApps: true,
    },
  },
} as const satisfies Record<string, Record<Capacity, HostFacts>>;
export type Host = keyof typeof HOST_FACTS;

/** A database reached over the network: every call leaves the host, and its server sets no cap. */
const REMOTE: DatabaseFacts = {
  dbCallsPerRun: NO_LIMIT,
  dbCallsPaidFrom: "outsideCallsPerRun",
  databaseBytes: NO_LIMIT,
  dbRowsWrittenPerDay: NO_LIMIT,
  dbRowsReadPerDay: NO_LIMIT,
};

/** The databases a store runs on (packages/database/src/provider.ts), each with a row for each capacity. */
export const DATABASE_FACTS = {
  d1: {
    small: {
      // Raise to 1,000 after the probe.
      dbCallsPerRun: 50,
      dbCallsPaidFrom: "dbCallsPerRun",
      databaseBytes: 500_000_000,
      dbRowsWrittenPerDay: 100_000,
      dbRowsReadPerDay: 5_000_000,
    },
    standard: {
      // Raise to 10,000 after the probe.
      dbCallsPerRun: 1_000,
      dbCallsPaidFrom: "dbCallsPerRun",
      databaseBytes: 10_000_000_000,
      dbRowsWrittenPerDay: NO_LIMIT,
      dbRowsReadPerDay: NO_LIMIT,
    },
  },
  // Small is the allowance of an account without a paid subscription; above it Turso bills what is used.
  turso: {
    small: { ...REMOTE, databaseBytes: 5_000_000_000, dbRowsWrittenPerDay: 333_000, dbRowsReadPerDay: 16_600_000 },
    standard: REMOTE,
  },
  postgres: { small: REMOTE, standard: REMOTE },
} as const satisfies Record<string, Record<Capacity, DatabaseFacts>>;
export type StoreDatabase = keyof typeof DATABASE_FACTS;

/** What a store may do on one host, with one database, at one capacity. */
export function factsOf(capacity: Capacity, database: StoreDatabase = "d1", host: Host = "cloudflare"): Facts {
  return { ...HOST_FACTS[host][capacity], ...DATABASE_FACTS[database][capacity] };
}

// ── Costs ────────────────────────────────────────────────────────────────

/** The facts a limit is paid from. A database call is always written as `dbCallsPerRun`; `costsOn` pays it from where the database's facts say. */
type Resource = "cpuMsPerRun" | "dbCallsPerRun" | "outsideCallsPerRun" | "databaseBytes" | "dbRowsWrittenPerDay" | "dbRowsReadPerDay" | "requestsPerDay";

export interface Limit {
  /** What it bounds, in one sentence. */
  readonly means: string;
  /** Per resource: what the rest of the run (or day) keeps, then what one unit of the limit costs. */
  readonly costs: Partial<Record<Resource, readonly [kept: number, each: number]>>;
  /** Where the costs come from: the test that measures them, or "Estimate: ...". */
  readonly from: string;
  readonly floor: number;
  readonly ceiling: number;
  /** Why no more, however much the host allows. */
  readonly ceilingWhy: string;
  /** The ceiling also holds for a store's own value (a contract, a statement's size, memory). */
  readonly fixed?: true;
  /** Values are whole multiples of this (default 1). */
  readonly step?: number;
  /** A time between runs: less is dearer, so the value is the shortest the facts pay for. */
  readonly spacing?: true;
}

/** Something the store does or does not do. */
interface Choice {
  readonly means: string;
  readonly when: (facts: Facts) => boolean;
  readonly from: string;
}

const limit = (spec: Limit): Limit => spec;
const choice = (spec: Choice): Choice => spec;

const TICK_TEST = "apps/api/src/maintenance-budget.test.ts";
const BUDGETS = "apps/api/src/testing/capacity-budgets.ts";
/** CPU of one item, in workerd (`pnpm capacity:budget --workerd`): the best of 20 runs, on 2026-12-25. */
const CPU_TEST = "apps/api/src/capacity-workerd.test.ts";
/** One recommendation refresh: five database calls and up to 17,000 rows read, then up to 800 rows a product. */
const RANKING_ROWS = [17_000, 800] as const;
const RANKING_CPU = `${CPU_TEST}: 0.5 to 0.8 ms each, 2 to 5 ms where nearly every product shares a list with 1,000 others`;

/**
 * Database calls a request keeps for itself: the platform's own around it (6)
 * and room (4). A tick keeps 35: its busiest maintenance job.
 */
const REQUEST = 10;
const TICK = 35;
/** What a maintenance job leaves the drains of its tick. */
const DRAINS = 15;
/**
 * The day's row writes that background work may take, in shares of whatever the database allows, so the parts never add
 * up to more than the whole: the search index's and the history clean-up's. Checkout keeps the rest.
 */
const INDEX_WRITES = 0.24;
const RETENTION_WRITES = 0.06;
/** `rows` a day out of `part` of the day's writes. */
const ofTheDay = (part: number, rows: number) => [0, rows / part] as const;
/** Minutes between two index slices, times the CPU a run has: a run of 10 ms takes one in 15 minutes. */
const SLICE_SPACING = [0, 150] as const;
/** Calls of one order's whole status change with its stock, history and message. */
const ORDER_CHANGE = 28;
/** Calls of recording one delivered order's cash: its own read, then the single order's command. */
const CASH_COLLECTION = 16;

const TICK_WHY = "a larger share finishes no sooner: the next tick is a minute away";
const STATEMENT_WHY = "one statement binds at most 100 values";
const API_WHY = "the API contract accepts no more in one request";

// Built in a marked call, so a bundle that reads no limit carries none of the table (a buyer page, the dashboard).
export const LIMITS = /* @__PURE__ */ (() => ({
  sameOriginMedia: choice({
    means: "The photos of a page's first screen come from the store's own address, so they reuse its connection. Each costs a request; every other photo comes straight from storage.",
    when: (facts) => facts.requestsPerDay === NO_LIMIT,
    from: "docs/STOREFRONT-PERFORMANCE.md",
  }),
  /**
   * Work left as due rows (outboxes, deliveries, payment events, cursors) is drained in the run that wrote it and on every
   * tick. Each drain takes at most its share and leaves the rest due.
   */
  background: {
    eventsPerDrain: limit({
      means: "Due events one drain hands to their webhooks and apps.",
      costs: { cpuMsPerRun: [6, 0.05] },
      from: `${CPU_TEST}: 0.02 to 0.04 ms each with three webhooks; the database calls do not grow with the count (${BUDGETS}, event-drain)`,
      floor: 1, ceiling: 50, ceilingWhy: TICK_WHY,
    }),
    isolatedEventsPerDrain: limit({
      means: "Events that keep failing which one drain handles alone, so they never hold up fresh ones.",
      costs: { dbCallsPerRun: [40, 4] },
      from: `${BUDGETS}, event-drain-lapsed-backlog`,
      floor: 1, ceiling: 10, ceilingWhy: TICK_WHY,
    }),
    deliveriesPerDrain: limit({
      means: "Webhook and app deliveries one tick sends.",
      costs: { dbCallsPerRun: [34, 4], outsideCallsPerRun: [20, 1] },
      from: `${BUDGETS}, event-drain-5-apps-3-webhooks`,
      floor: 1, ceiling: 25, ceilingWhy: TICK_WHY,
    }),
    deliveriesAfterWrite: limit({
      means: "Deliveries sent right after a write, in the write's own run.",
      costs: { dbCallsPerRun: [41, 4], outsideCallsPerRun: [20, 1] },
      from: `${BUDGETS}, order-full-refund-cancel-subscribers`,
      floor: 1, ceiling: 25, ceilingWhy: "the tick sends the rest",
    }),
    notificationsPerDrain: limit({
      means: "Order messages one drain sends, each to all its channels.",
      costs: { dbCallsPerRun: [TICK, 14], outsideCallsPerRun: [30, 5] },
      from: `${BUDGETS}, notification-order-created-payable`,
      floor: 1, ceiling: 20, ceilingWhy: "a request sends them in the half minute it has after its answer",
    }),
    notificationsPerTick: limit({
      means: "Order messages one tick sends while the run has database calls left, once its other jobs had their turn.",
      costs: { cpuMsPerRun: [4, 1.5] },
      from: `${CPU_TEST}: 1.4 ms each. The calls are counted as they are made`,
      floor: 1, ceiling: 60, ceilingWhy: "providers take about one a second, and the next tick is a minute away",
    }),
    paymentEventsPerDrain: limit({
      means: "Payment events one tick tries again.",
      costs: { dbCallsPerRun: [20, 24], outsideCallsPerRun: [20, 1] },
      from: `${BUDGETS}, payment-webhook-confirmed`,
      floor: 1, ceiling: 10, ceilingWhy: TICK_WHY,
    }),
    autoFulfilPerRun: limit({
      means: "Paid orders one run fulfils by itself.",
      costs: { dbCallsPerRun: [DRAINS, 19] },
      from: `${TICK_TEST}, autoFulfil: 11 for a plain order, 19 for the dearest`,
      floor: 1, ceiling: 50, ceilingWhy: TICK_WHY,
    }),
    courierSilentHours: limit({
      means: "Hours a courier parcel goes without news before the store asks its courier.",
      costs: {},
      from: "The same everywhere: couriers move a parcel by the day, so four asks a day lose none of them",
      floor: 6, ceiling: 6, ceilingWhy: "buyers and staff should hear the same day",
    }),
    courierChecksPerDrain: limit({
      means: "Silent courier parcels one tick asks about.",
      costs: { dbCallsPerRun: [TICK, 20], outsideCallsPerRun: [20, 2] },
      from: "apps/api/src/plugins/providers/courier.test.ts: 20 database calls for one parcel that moved, 15 each further one; a key renewal and the question outside",
      floor: 1, ceiling: 10, ceilingWhy: "a courier's API is asked one parcel after another",
    }),
    channelPhotosPerDrain: limit({
      means: "Photos from chat channels one run fetches, right after their message or on a tick.",
      costs: { dbCallsPerRun: [TICK, 9], outsideCallsPerRun: [20, 4] },
      from: "apps/api/src/plugins/inbox.e2e.test.ts: at most 9 database calls for a photo whose app says where it is; the app's question, the file and two redirects outside",
      floor: 1, ceiling: 10, ceilingWhy: "a channel's files are fetched one after another in the half minute a request has after its answer",
    }),
    pluginCronPerRun: limit({
      means: "Apps whose due scheduled job one tick runs.",
      costs: { dbCallsPerRun: [REQUEST, 30] },
      from: "Estimate: the claim, the host's own reads and about 20 calls of the app",
      floor: 1, ceiling: 25, ceilingWhy: "they run one after another inside a three-minute budget",
    }),
    recommendationProductsAfterWrite: limit({
      means: "Products whose recommendations a product save works out again right after it.",
      costs: { cpuMsPerRun: [5, 1], dbRowsReadPerDay: [900_000 + 50 * RANKING_ROWS[0], 50 * RANKING_ROWS[1]] },
      from: `${RANKING_CPU}. Estimate: 50 saves a day`,
      floor: 1, ceiling: 40, ceilingWhy: "the daily round refreshes the rest",
    }),
    recommendationRotationPerRun: limit({
      means: "Products one step of the daily recommendation round visits.",
      costs: { cpuMsPerRun: [6, 1], dbRowsReadPerDay: [900_000 + 63 * RANKING_ROWS[0], 63 * RANKING_ROWS[1]] },
      from: "As recommendationProductsAfterWrite, 63 steps a day",
      floor: 1, ceiling: 32, ceilingWhy: "a round of 3,000 products a day needs no more",
    }),
    nightlySoldRecommendationLimit: limit({
      means: "Products sold in the last day whose recommendations the nightly run works out again.",
      costs: { cpuMsPerRun: [5, 1] },
      from: RANKING_CPU,
      floor: 1, ceiling: 200, ceilingWhy: "the daily round visits every product anyway",
    }),
    /** Fills the search text of rows that have none (older rows, and rows SQL wrote), last in the tick. */
    searchTextBackfill: {
      everyMinutes: limit({
        means: "Minutes between two slices of the search-text fill.",
        costs: { dbRowsWrittenPerDay: ofTheDay(INDEX_WRITES / 2, 1_440 * 120), cpuMsPerRun: SLICE_SPACING },
        from: "packages/core/src/search/index-write-budget.test.ts: a row costs about 12 rows written, a slice 120. Estimate: a slice is half a small run's CPU",
        floor: 1, ceiling: 1_440, ceilingWhy: "at least once a day", spacing: true,
      }),
      rows: limit({
        means: "Rows one slice of the search-text fill handles.",
        costs: { dbRowsWrittenPerDay: ofTheDay(INDEX_WRITES / 2, 96 * 12), cpuMsPerRun: [5, 0.1] },
        from: "packages/core/src/search/index-write-budget.test.ts: 12 rows written each, 96 slices a day. Estimate: 0.1 ms each",
        floor: 1, ceiling: 250, ceilingWhy: TICK_WHY,
      }),
      characters: limit({
        means: "Characters of rich text one slice of the search-text fill reads.",
        costs: { cpuMsPerRun: [5, 5 / 40_000] },
        from: "packages/shared/src/search-text.ts: about 5 ms for 40,000 characters",
        // One row's text at its longest (SEARCH_HTML_MAX_LENGTH), or a long row would never be filled.
        floor: 40_000, ceiling: 2_000_000, ceilingWhy: TICK_WHY,
      }),
    },
    /** Brings the search index rows an upgrade left to the schedule up to date, newest first, then never runs again. */
    fts5Reindex: {
      everyMinutes: limit({
        means: "Minutes between two slices of the search-index fill.",
        costs: { dbRowsWrittenPerDay: ofTheDay(INDEX_WRITES, 1_440 * 250), cpuMsPerRun: SLICE_SPACING },
        from: "packages/core/src/search/index-write-budget.test.ts: a day of slices spends indexWritesPerDay. Estimate: as searchTextBackfill",
        floor: 1, ceiling: 1_440, ceilingWhy: "at least once a day", spacing: true,
      }),
      writes: limit({
        means: "Rows one slice of the search-index fill writes, about five for each row it changes.",
        costs: { dbRowsWrittenPerDay: ofTheDay(INDEX_WRITES, 96) },
        from: `${CPU_TEST}: under 1 ms of CPU for 1,000 rows, so the day's index writes decide, over 96 slices`,
        floor: 5, ceiling: 4_000, ceilingWhy: TICK_WHY,
      }),
      reads: limit({
        means: "Rows one slice of the search-index fill reads.",
        costs: { cpuMsPerRun: [6, 0.002], dbRowsReadPerDay: [4_000_000, 96] },
        from: `${CPU_TEST}: under 1 ms for 1,000 rows; 96 slices a day`,
        floor: 1, ceiling: 20_000, ceilingWhy: TICK_WHY,
      }),
    },
    indexWritesPerDay: limit({
      means: "Rows a day all index work together (search, app records) may write, so it never takes the writes checkout needs.",
      costs: { dbRowsWrittenPerDay: ofTheDay(INDEX_WRITES, 1) },
      from: "packages/core/src/search/index-write-budget.test.ts: a day can pass it by at most about 950 rows",
      floor: 1, ceiling: NO_LIMIT, ceilingWhy: "",
    }),
    /** Fills an index or total an app's update added, over the records there were. */
    objectBuildPagesPerDrain: limit({
      means: "Pages of 90 app records one drain indexes and adds up for an app's update.",
      costs: { cpuMsPerRun: [5, 2], dbCallsPerRun: [TICK, 1] },
      from: "packages/core/src/modules/objects/build.databases.test.ts: one database call a page. Estimate: 0.02 ms a record; its writes count against indexWritesPerDay",
      floor: 1, ceiling: 200, ceilingWhy: TICK_WHY,
    }),
    catalogRebuildChunk: limit({
      means: "Products one step of a catalogue rebuild works out.",
      costs: { cpuMsPerRun: [5.5, 0.05] },
      from: `${CPU_TEST}: 0.02 to 0.04 ms each`,
      floor: 1, ceiling: 900, ceilingWhy: "a step commits as one batch, which must end within 30 seconds",
    }),
    catalogRebuildChunksPerDrain: limit({
      means: "Rebuild steps one drain runs.",
      costs: { cpuMsPerRun: [5, 5], dbCallsPerRun: [TICK, REQUEST] },
      from: `${CPU_TEST}: up to 3.5 ms before the first product. Estimate: 10 database calls a step`,
      floor: 1, ceiling: 10, ceilingWhy: TICK_WHY,
    }),
    catalogBandRefreshChunk: limit({
      means: "Products one step works out again after the store's low-stock level changed.",
      costs: { cpuMsPerRun: [5, 0.005] },
      from: "Estimate: one statement, 0.005 ms a product",
      floor: 1, ceiling: 5_000, ceilingWhy: "one statement must end within 30 seconds",
    }),
    catalogDriftCheckPerNight: limit({
      means: "Products a night compared with what the catalogue pages show.",
      costs: { cpuMsPerRun: [5.5, 0.01] },
      from: "Estimate: 0.01 ms each",
      floor: 1, ceiling: 9_000, ceilingWhy: "the check moves on through the catalogue every night",
    }),
    bulkRunCallsPerDrain: limit({
      means: "Database calls one drain spends on bulk changes and app jobs before it leaves the rest due. A step that has begun ends.",
      costs: { dbCallsPerRun: [29, 1] },
      from: `${BUDGETS}, bulk-run-chunk: 7 for 90 items of a bulk change`,
      floor: 7, ceiling: 300, ceilingWhy: "the same run may hold every maintenance job (600 calls)",
    }),
    feedFileChecksPerDrain: limit({
      means: "Product feed files one drain checks and splits.",
      costs: { dbCallsPerRun: [TICK, 3] },
      from: "packages/core/src/modules/catalog/feed-files.ts: two reads and at most one write each",
      floor: 1, ceiling: 50, ceilingWhy: TICK_WHY,
    }),
    bundledAppSyncsPerTick: limit({
      means: "Built-in apps one tick installs or updates after a deploy.",
      costs: { dbCallsPerRun: [REQUEST, 30] },
      from: "Estimate: an install is about 30 database calls",
      floor: 1, ceiling: 100, ceilingWhy: "a deploy carries fewer built-in apps than that",
    }),
  },
  maintenance: {
    sweepEveryMinutes: limit({
      means: "Minutes between two maintenance ticks. A host that cannot run every job in one tick runs some every minute instead.",
      // One rotation of every job costs at most 600 calls: a host with fewer spreads it out.
      costs: {},
      from: `${TICK_TEST}: every job together costs at most 600 database calls`,
      floor: 1, ceiling: 15, ceilingWhy: "maintenance never waits longer than a quarter of an hour", spacing: true,
    }),
    sweepsPerTick: limit({
      means: "Maintenance jobs one tick runs.",
      costs: { dbCallsPerRun: [15, 26] },
      from: `${TICK_TEST}: 26 database calls a job on average, 35 at most`,
      floor: 1, ceiling: 64, ceilingWhy: "there are fewer jobs than that",
    }),
    staleOrdersPerRun: limit({
      means: "Abandoned unpaid orders one run closes, giving back their stock and gift cards.",
      costs: { dbCallsPerRun: [16, 17] },
      from: `${TICK_TEST}, staleOrders`,
      floor: 1, ceiling: 25, ceilingWhy: TICK_WHY,
    }),
    digitalUploadsPerState: limit({
      means: "Unfinished and replaced digital files one run removes, of each.",
      costs: { dbCallsPerRun: [38, 2] },
      from: TICK_TEST,
      floor: 1, ceiling: 25, ceilingWhy: TICK_WHY,
    }),
    orphanAttachmentsPerRun: limit({
      means: "Message pictures nobody sent which one run removes.",
      costs: { dbCallsPerRun: [30, 2] },
      from: TICK_TEST,
      floor: 1, ceiling: 50, ceilingWhy: TICK_WHY,
    }),
    mediaRowsPerRun: limit({
      means: "Unfinished uploads and stalled file deletes one run ends, of each.",
      costs: { dbCallsPerRun: [20, 14] },
      from: `${TICK_TEST}, uploadSweep`,
      floor: 1, ceiling: 25, ceilingWhy: TICK_WHY,
    }),
    bookedClaimsPerRun: limit({
      means: "Courier bookings cut off half way which one run finishes.",
      costs: { dbCallsPerRun: [REQUEST, ORDER_CHANGE] },
      from: `${TICK_TEST}, bookedClaims`,
      floor: 1, ceiling: 10, ceilingWhy: TICK_WHY,
    }),
    limitScale: limit({
      means: "The share of its full row limit each other maintenance job uses.",
      costs: { cpuMsPerRun: [5, 25] },
      from: "Estimate: a job at its full limit takes about 25 ms",
      floor: 0.05, ceiling: 1, ceilingWhy: "1 is the full limit", step: 0.05, fixed: true,
    }),
    unorderedCartBytes: limit({
      means: "Carts nobody ordered that the store keeps, and as much again of the details typed at checkout; the largest go first.",
      costs: { databaseBytes: [400_000_000, 3], dbRowsReadPerDay: [4_500_000, 0.02] },
      from: "Estimate: 2.5 KB each, read once an hour; the typed details are also in the search index",
      floor: 10_000_000, ceiling: 1_000_000_000, ceilingWhy: "about 400,000 carts, all read every hour",
    }),
    retentionRowsPerDay: limit({
      means: "Rows of old order history deleted a day.",
      costs: { dbRowsWrittenPerDay: ofTheDay(RETENTION_WRITES, 1) },
      from: "apps/api/src/sweep-rows-read.test.ts",
      floor: 1, ceiling: NO_LIMIT, ceilingWhy: "",
    }),
  },
  lists: {
    countCap: limit({
      means: "Rows a list counts for its total when it pages by number or one index alone answers the count; past it the total reads \"N+\".",
      costs: { dbRowsReadPerDay: [4_500_000, 500] },
      from: "Estimate: 500 counted lists a day, a row read for each row counted",
      floor: 100, ceiling: 10_000, ceilingWhy: "nobody pages further, and every counted row is read each time",
    }),
    maxOffset: limit({
      means: "How deep a numbered page goes; past it a list goes on with next and previous.",
      costs: { dbRowsReadPerDay: [4_500_000, 500] },
      from: "As countCap: a numbered page reads every row before it",
      floor: 100, ceiling: 10_000, ceilingWhy: "nobody pages further, and every row before the page is read each time",
    }),
    bulkPerRowSlice: limit({
      means: "Items one request restores or deletes for good.",
      costs: { dbCallsPerRun: [REQUEST, 5] },
      from: "Estimate: about 5 database calls an item",
      floor: 1, ceiling: 90, ceilingWhy: STATEMENT_WHY, fixed: true,
    }),
    bulkEditQueries: limit({
      means: "Database calls one save of the bulk editor may spend; the editor sends the rest next.",
      costs: { dbCallsPerRun: [23, 1] },
      from: "packages/core/src/modules/product-admin/bulk-edit.d1.test.ts: 5 calls of the route and 18 of the work after it",
      floor: 6, ceiling: 850, ceilingWhy: "the work after a save of 40 products takes 125 more", fixed: true,
    }),
    facetLiveProducts: limit({
      means: "Products a searched or filtered listing counts its filters over; past it the filters show the whole category's counts.",
      costs: { dbRowsReadPerDay: [2_600_000, 200 * 40] },
      from: "scripts/scale-proof.mjs: about 40 rows read a product, 200 uncached listings a day",
      floor: 1, ceiling: 5_000, ceilingWhy: "a slower page than the counts are worth",
    }),
    feedProductsPerRequest: limit({
      means: "Products one feed file holds; a larger catalogue is several files.",
      costs: { cpuMsPerRun: [5, 0.005] },
      from: "Estimate: 0.005 ms a product",
      floor: 100, ceiling: 5_000, ceilingWhy: "one file is built in memory", fixed: true,
    }),
  },
  priceLists: {
    pricesPerCurrencyChange: limit({
      means: "List prices one change of a market's currency may write; it writes them in one save, so more are refused.",
      costs: { dbRowsWrittenPerDay: ofTheDay(0.2, 6) },
      from: "apps/api/src/market-currency-writes.test.ts: a price is 6 rows, its two indexes and its product's checkout fence with it",
      floor: 100, ceiling: 10_000, ceilingWhy: "one save commits as one batch, which must end within 30 seconds",
    }),
  },
  /** One request handles this many and hands back the rest, which the dashboard sends next. */
  bulkOrders: {
    confirm: limit({
      means: "Orders one request confirms.",
      costs: { cpuMsPerRun: [4, 0.3] },
      from: `${CPU_TEST}: 0.3 ms each and 2 to 4 ms before the first; ${BUDGETS}, bulk-confirm: one batch for 30 orders`,
      floor: 1, ceiling: 90, ceilingWhy: STATEMENT_WHY, fixed: true,
    }),
    confirmStockRepairs: limit({
      means: "Of those, restored orders whose stock is reserved again.",
      costs: { dbCallsPerRun: [REQUEST, ORDER_CHANGE] },
      from: `${BUDGETS}, bulk-confirm-repair`,
      floor: 1, ceiling: 20, ceilingWhy: "a longer request looks stuck",
    }),
    send: limit({
      means: "Orders one request marks as sent.",
      costs: { dbCallsPerRun: [REQUEST, ORDER_CHANGE] },
      from: `${TICK_TEST}, bookedClaims (the same status change)`,
      floor: 1, ceiling: 30, ceilingWhy: "a longer request looks stuck",
    }),
    collect: limit({
      means: "Orders one request records a courier's cash for.",
      costs: { dbCallsPerRun: [REQUEST, CASH_COLLECTION] },
      from: `${BUDGETS}, bulk-cod-collect: the single order's own command, one order after another`,
      floor: 1, ceiling: 30, ceilingWhy: "a longer request looks stuck",
    }),
    ship: limit({
      means: "Orders one request books with a courier.",
      costs: { dbCallsPerRun: [REQUEST, ORDER_CHANGE], outsideCallsPerRun: [REQUEST, 1] },
      from: `${TICK_TEST}, bookedClaims, and one call to the courier each`,
      floor: 1, ceiling: 20, ceilingWhy: "a longer request looks stuck",
    }),
  },
  /** Files buyers send. An app declares its own size and count within these. */
  uploads: {
    maxBytes: limit({
      means: "Largest file a buyer can send.",
      costs: { cpuMsPerRun: [5, 5 / MIB] },
      // 5 MB is dearer than a run of 10 ms, but the host lets a rare run go over, and less refuses phone photos.
      from: `${CPU_TEST}: 3 to 5 ms a megabyte. Never under 5 MB, the size of a phone's photo`,
      floor: 5 * MIB, ceiling: 20 * MIB, ceilingWhy: "a file is read whole into memory", step: MIB, fixed: true,
    }),
    maxFiles: limit({
      means: "Files one answer holds.",
      costs: { cpuMsPerRun: [7, 1] },
      from: "Estimate: 1 ms a file at checkout",
      floor: 1, ceiling: 10, ceilingWhy: "a checkout form with more is not usable", fixed: true,
    }),
    stagedPerVisitor: limit({
      means: "Files one person can have waiting: before they order, or with one app.",
      costs: { dbRowsWrittenPerDay: [90_000, 500] },
      from: "Estimate: 5 rows written a file, 100 such visitors a day",
      floor: 1, ceiling: 60, ceilingWhy: "more is abuse, not shopping",
    }),
    pageBytesPerPerson: limit({
      means: "Files one person may have waiting with one app, given on its own pages, together.",
      costs: {},
      from: "The same everywhere: ten of a phone's photos",
      floor: 50 * MIB, ceiling: 50 * MIB, ceilingWhy: "a page takes a few photos, not an archive",
    }),
    pageBytesPerApp: limit({
      means: "Files people may have waiting with one app, given on its own pages, together.",
      costs: {},
      from: "The same everywhere: twenty people at their most",
      floor: 1_024 * MIB, ceiling: 1_024 * MIB, ceilingWhy: "files are handed over, not archived",
    }),
    pageBytesPerStore: limit({
      means: "The same for all apps of the store together.",
      costs: {},
      from: "The same everywhere: under half of the 10 GB a free account keeps",
      floor: 4_096 * MIB, ceiling: 4_096 * MIB, ceilingWhy: "the storage is the store's own photos first",
    }),
    photoBytesPerApp: limit({
      means: "Photos one app brought into the store, from its own files or from an address, together: past it `media.import_file` makes no more.",
      costs: {},
      from: "The same everywhere: about 1,300 of a phone's photos, and under half of the 10 GB a free account keeps",
      floor: 4_096 * MIB, ceiling: 4_096 * MIB, ceilingWhy: "whoever sends an app photos must not fill the store; a marketplace may raise it",
    }),
    sweepPerRun: limit({
      means: "Unused files one run removes.",
      costs: { dbCallsPerRun: [30, 2] },
      from: TICK_TEST,
      floor: 1, ceiling: 50, ceilingWhy: TICK_WHY,
    }),
  },
  batchCreates: {
    products: limit({
      means: "Products one create request takes.",
      costs: { dbCallsPerRun: [REQUEST + 8, 5] },
      from: "apps/api/src/routes/admin/resources-batch.d1.test.ts",
      floor: 1, ceiling: 20, ceilingWhy: API_WHY, fixed: true,
    }),
    categories: limit({
      means: "Categories one create request takes.",
      costs: { dbCallsPerRun: [REQUEST + 2, 3] },
      from: "apps/api/src/routes/admin/resources-batch.d1.test.ts",
      floor: 1, ceiling: 50, ceilingWhy: API_WHY, fixed: true,
    }),
    brands: limit({
      means: "Brands one create request takes.",
      costs: { dbCallsPerRun: [REQUEST + 2, 2] },
      from: "apps/api/src/routes/admin/resources-batch.d1.test.ts",
      floor: 1, ceiling: 50, ceilingWhy: API_WHY, fixed: true,
    }),
  },
  /** Photos a product create fetches from web addresses. More, or larger, ones are imported first and named by id. */
  productImageImports: {
    perCreate: limit({
      means: "Photos one product create fetches.",
      costs: { dbCallsPerRun: [REQUEST + 16, 10], outsideCallsPerRun: [REQUEST, 1] },
      from: "apps/api/src/routes/admin/products-create.d1.test.ts",
      floor: 1, ceiling: 20, ceilingWhy: "a longer request looks stuck",
    }),
    maxBytes: limit({
      means: "Largest photo it fetches.",
      costs: { cpuMsPerRun: [5, 1 / MIB] },
      from: "Estimate: 1 ms of checking a megabyte; 2 database calls a further 5 MB",
      floor: MIB, ceiling: 20 * MIB, ceilingWhy: "the largest photo the store keeps", step: MIB, fixed: true,
    }),
  },
  /** What one network address may ask of the API, so it cannot spend the store's day alone. */
  requests: {
    readsPerMinute: limit({
      means: "Uncached reads one address makes a minute. Sized for many buyers behind one mobile or campus network.",
      costs: { requestsPerDay: [40_000, 100] },
      from: "Estimate: an address at its cap for 100 minutes leaves 40,000 requests of the day",
      floor: 60, ceiling: 3_000, ceilingWhy: "a flood, not shopping",
    }),
    checkoutStepsPerMinute: limit({
      means: "Cart saves, checks and quotes one address makes a minute, beside each cart's own 60; and, counted apart, its order attempts.",
      costs: { dbRowsWrittenPerDay: [40_000, 200], dbRowsReadPerDay: [2_000_000, 5_200] },
      from: `${BUDGETS}, checkout-20-quote (2 rows written, 52 read). Estimate: at the cap for 100 minutes a day`,
      floor: 60, ceiling: 1_200, ceilingWhy: "a flood, not a network of buyers",
    }),
    ordersPerMinute: limit({
      means: "Orders one address places a minute.",
      costs: { dbRowsWrittenPerDay: [40_000, 17_300] },
      from: `${BUDGETS}, checkout-20-commit (173 rows written). Estimate: at the cap for 100 minutes a day`,
      floor: 60, ceiling: 600, ceilingWhy: "more orders a minute from one address are not buyers",
    }),
    savedCartKilobytesPerMinute: limit({
      means: "Kilobytes of carts, and of checkout details apart, that one address saves a minute without ordering.",
      costs: { databaseBytes: [400_000_000, 60 * 3_000] },
      from: "Estimate: an address at its cap for the hour between two clean-ups; an ordinary cart is 1 to 5 KB",
      floor: 1_200, ceiling: 6_000, ceilingWhy: "a flood, not a network of buyers",
    }),
    providerCallbacksPerMinute: limit({
      means: "Payment and courier callbacks a minute from one network that fail their check.",
      costs: { requestsPerDay: [70_000, 100] },
      from: "Estimate: as readsPerMinute, leaving 70,000",
      floor: 60, ceiling: 1_200, ceilingWhy: "a flood, not a provider",
    }),
  },
  /** What one app may do. Its manifest can ask for less, never more. Floors are promised to app developers. */
  plugins: {
    cpuMs: limit({
      means: "CPU time (ms) of one run of an added app. A built-in app shares the store's own run instead.",
      costs: { cpuMsPerRun: [0, 1] },
      from: "The run's own CPU",
      floor: 50, ceiling: 200, ceilingWhy: "an app must not make a buyer wait",
    }),
    wallMs: limit({
      means: "Time (ms) one run of an app may take, waiting included.",
      costs: { cpuMsPerRun: [0, 0.001] },
      from: "Estimate: waiting costs a thousandth of its time in CPU",
      floor: 10_000, ceiling: 30_000, ceilingWhy: "an app must not hold a run open",
    }),
    subrequests: limit({
      means: "Platform and network calls one run of an app may make.",
      costs: { dbCallsPerRun: [0, 1], outsideCallsPerRun: [0, 1] },
      from: "Each is a database call or an outside request of the run",
      floor: 50, ceiling: 10_000, ceilingWhy: "a run that makes more should be a background job",
    }),
    storageBytes: limit({
      means: "Data one app may keep; past it the app can only delete.",
      costs: { databaseBytes: [10_000_000, 9.2] },
      from: "About a ninth of the database for one app",
      floor: 50 * MIB, ceiling: 1_024 * MIB, ceilingWhy: "the database is the store's first", step: MIB,
    }),
    fileBytes: limit({
      means: "Largest file one app can make.",
      costs: { cpuMsPerRun: [5, 0.5 / MIB] },
      from: "Estimate: passed on as it is read",
      floor: 10 * MIB, ceiling: 100 * MIB, ceilingWhy: "a longer export is several files", step: MIB,
    }),
    filesBytes: limit({
      means: "Files one app may keep together.",
      costs: {},
      from: "The same everywhere",
      floor: 500 * MIB, ceiling: 500 * MIB, ceilingWhy: "files are handed over, not archived",
    }),
    invocationsPerMinute: limit({
      means: "Event, route and scheduled runs of one app a minute.",
      costs: { requestsPerDay: [40_000, 100] },
      from: "Estimate: as requests.readsPerMinute",
      floor: 600, ceiling: 6_000, ceilingWhy: "a loop, not work",
    }),
    breachesBeforeStop: limit({
      means: "Times in an hour an app may pass a limit before the store stops it.",
      costs: {},
      from: "The same everywhere",
      floor: 5, ceiling: 5, ceilingWhy: "a merchant hears about it within minutes",
    }),
    callsPerMinute: limit({
      means: "Operations one app calls on the store a minute (`ctx.api.call`); its requests to other services (`ctx.http.fetch`) get as many again.",
      costs: { dbRowsWrittenPerDay: [40_000, 1_000] },
      from: "Estimate: 10 rows written by a call that changes something, at the cap for 100 minutes a day",
      floor: 60, ceiling: 300, ceilingWhy: "more work belongs in one bulk operation or a background job", step: 60,
    }),
    messagesPerMinute: limit({
      means: "Emails, texts, staff notices and pushes one app sends a minute.",
      costs: { dbRowsWrittenPerDay: [40_000, 1_000] },
      from: `${BUDGETS}, notification-order-created (11 rows written). Estimate: at the cap for 100 minutes a day`,
      floor: 60, ceiling: 300, ceilingWhy: "faster is spam",
    }),
    runningJobs: limit({
      means: "Background jobs one app may have running at once.",
      costs: { dbCallsPerRun: [29, 7] },
      from: "A tick moves each one step of about 7 calls",
      floor: 3, ceiling: 10, ceilingWhy: "each waits for the others",
    }),
    waitingJobs: limit({
      means: "Background jobs one app may have waiting for their time, its running ones counted with them.",
      costs: { databaseBytes: [418_000_000, 80 * KIB], dbRowsReadPerDay: [4_000_000, 1_000] },
      from: "packages/shared/src/plugins/jobs.ts: at most 80 KiB each (input and state). Estimate: 1,000 starts a day, each counting them (near the limit; below it a start counts none)",
      floor: 1_000, ceiling: 10_000, ceilingWhy: "near the limit each start counts them; an app keeps a longer list as its own records",
    }),
    heldEventDays: limit({
      means: "Days an app that is turned off keeps its events, to receive when it runs again.",
      costs: { databaseBytes: [430_000_000, 10_000_000] },
      from: "Estimate: 10 MB of events a day",
      floor: 7, ceiling: 30, ceilingWhy: "older events mislead more than they help",
    }),
    heldEvents: limit({
      means: "Events it keeps at most; the oldest go first.",
      costs: { dbRowsWrittenPerDay: [90_000, 5] },
      from: "Estimate: 5 rows written to keep, send and delete one",
      floor: 2_000, ceiling: 50_000, ceilingWhy: "they are all sent when the app is turned on",
    }),
  },
}) as const)();

// ── Values ───────────────────────────────────────────────────────────────

type Values<T> = { readonly [K in keyof T]: T[K] extends Limit ? number : T[K] extends Choice ? boolean : Values<T[K]> };

/** How a new password hash is made. Existing hashes keep the parameters they carry. */
export type PasswordHashSpec =
  | { readonly algorithm: "pbkdf2-sha256"; readonly iterations: number }
  | { readonly algorithm: "scrypt"; readonly N: number; readonly r: number; readonly p: number };

/** The limits by name (`limits.background.eventsPerDrain`). */
export interface StoreLimits extends Values<typeof LIMITS> {
  readonly capacity: Capacity;
  /** The strongest hash a sign-in's CPU pays for. It follows the host and cannot be tuned, so nobody weakens it. */
  readonly password: PasswordHashSpec;
}

/** Runs of 100 ms or more of CPU take the memory-hard hash (about 80 ms); 10 ms takes 30,000 rounds (under 5 ms, apps/api/src/capacity-workerd.test.ts). */
function passwordHash(facts: Facts): PasswordHashSpec {
  return facts.cpuMsPerRun >= 100
    ? { algorithm: "scrypt", N: 16_384, r: 16, p: 1 }
    : { algorithm: "pbkdf2-sha256", iterations: 30_000 };
}

/** Database calls of a tick that runs every maintenance job (`sweepEveryMinutes`). */
export const WHOLE_ROTATION_DB_CALLS = 600;

const isLimit = (node: object): node is Limit => "costs" in node;
const isChoice = (node: object): node is Choice => "when" in node;

/** Every limit with its dotted name, in the table's order. */
export function* namedLimits(node: object = LIMITS, prefix = ""): Generator<[name: string, spec: Limit | Choice]> {
  for (const [key, child] of Object.entries(node) as Array<[string, object]>) {
    const name = prefix + key;
    if (isLimit(child) || isChoice(child)) yield [name, child];
    else yield* namedLimits(child, `${name}.`);
  }
}

/** Division of decimal costs leaves dust (0.1 + 0.2): a value a billionth short of a whole number is that number. */
const whole = (value: number, round: (value: number) => number) => (Math.abs(value - Math.round(value)) < 1e-6 ? Math.round(value) : round(value));

type Cost = readonly [kept: number, each: number];

/** What a limit costs with this store's database: where a database call is an outside request, both are paid from one allowance. */
export function costsOn(spec: Limit, facts: Facts): Partial<Record<Resource, Cost>> {
  const { dbCallsPerRun: calls, ...costs } = spec.costs;
  const from = facts.dbCallsPaidFrom;
  if (!calls || from === "dbCallsPerRun") return spec.costs;
  const [kept, each] = costs[from] ?? [0, 0];
  return { ...costs, [from]: [calls[0] + kept, calls[1] + each] };
}

/** The most (for a spacing, the least) the facts pay for, and the resource that ends it. */
function affordable(spec: Limit, facts: Facts): { value: number; by: Resource | null } {
  const step = spec.step ?? 1;
  let value = spec.spacing ? 0 : NO_LIMIT;
  let by: Resource | null = null;
  for (const [resource, [kept, each]] of Object.entries(costsOn(spec, facts)) as Array<[Resource, Cost]>) {
    const room = facts[resource] - kept;
    if (room === NO_LIMIT) continue;
    const pays = spec.spacing
      ? (room > 0 ? whole(each / room, Math.ceil) : NO_LIMIT)
      : Math.max(0, whole(room / each / step, Math.floor) * step);
    if (spec.spacing ? pays > value : pays < value) [value, by] = [pays, resource];
  }
  return { value, by };
}

/** Where a value comes from: a fact's room, the limit's own floor or ceiling, or the store. */
type LimitOrigin = Resource | "floor" | "ceiling" | "host" | "store";

function derived(name: string, spec: Limit | Choice, facts: Facts): { value: number | boolean; origin: LimitOrigin } {
  if (isChoice(spec)) return { value: spec.when(facts), origin: "host" };
  // A store that runs every job in one tick needs no tick a minute.
  if (name === "maintenance.sweepEveryMinutes") {
    return facts[facts.dbCallsPaidFrom] >= WHOLE_ROTATION_DB_CALLS ? { value: spec.ceiling, origin: "ceiling" } : { value: spec.floor, origin: facts.dbCallsPaidFrom };
  }
  const { value, by } = affordable(spec, facts);
  if (value <= spec.floor) return { value: spec.floor, origin: value === spec.floor && by ? by : "floor" };
  if (value >= spec.ceiling) return { value: spec.ceiling, origin: "ceiling" };
  return { value, origin: by! };
}

/** A number for an operator to read, thousands apart: 100,000 or 0.005. */
const count = (value: number) => (value === NO_LIMIT ? "no limit" : String(value).replace(/\B(?<!\.\d*)(?=(\d{3})+(?!\d))/g, ","));

/** A fact in a few words, the same for every database. */
export function factMeans(fact: keyof Facts): string {
  const { means } = fact in HOST_FACT_NOTES ? HOST_FACT_NOTES[fact as keyof HostFacts] : DATABASE_FACT_NOTES.d1[fact as keyof DatabaseFacts];
  return means.split(";")[0]!;
}

/** Why a store cannot have `value` here, or null. */
function refusal(name: string, spec: Limit | Choice, value: unknown, facts: Facts): string | null {
  if (isChoice(spec)) return typeof value === "boolean" ? null : "must be true or false";
  if (typeof value !== "number" || Number.isNaN(value)) return `must be a number${spec.ceiling === NO_LIMIT ? " or \"unlimited\"" : ""}`;
  const step = spec.step ?? 1;
  if (value !== NO_LIMIT && whole(value / step, Math.floor) !== whole(value / step, Math.ceil)) return `must be a multiple of ${count(step)}`;
  if (value < spec.floor) return `must be at least ${count(spec.floor)}`;
  if (value > spec.ceiling && (spec.fixed || spec.spacing)) return `must be at most ${count(spec.ceiling)}: ${spec.ceilingWhy}`;
  if (value === NO_LIMIT && spec.ceiling !== NO_LIMIT) return "needs a number";
  const today = derived(name, spec, facts).value as number;
  // Always allowed: what the host gets anyway, and less work than that.
  if (spec.spacing ? value >= today : value <= today) return null;
  const { value: pays, by } = affordable(spec, facts);
  if (by === null || (spec.spacing ? value >= pays : value <= pays)) return null;
  const [kept, each] = costsOn(spec, facts)[by]!;
  return `needs more than this store has: ${factMeans(by)} is ${count(facts[by])}, ${count(kept)} is kept for other work and each costs ${count(each)}, so ${spec.spacing ? "at least" : "at most"} ${count(pays)}`;
}

interface LimitRow {
  readonly name: string;
  readonly spec: Limit | Choice;
  readonly value: number | boolean;
  readonly origin: LimitOrigin;
}
interface RefusedLimit {
  readonly name: string;
  readonly reason: string;
}

/**
 * Every limit of a store, with the store's own values on top. `own` is a flat map of names to values
 * (`{"lists.countCap": 5000}`; `"unlimited"` where a limit has no ceiling). A value the facts cannot pay for is refused
 * with the reason and the derived one stays, so a wrong entry never stops a store.
 */
export function resolveLimits(capacity: Capacity, facts: Facts, own: Readonly<Record<string, unknown>> = {}): { limits: StoreLimits; rows: LimitRow[]; refused: RefusedLimit[] } {
  const limits: Record<string, unknown> = { capacity, password: Object.freeze(passwordHash(facts)) };
  const rows: LimitRow[] = [];
  const refused: RefusedLimit[] = [];
  const groups = new Set<Record<string, unknown>>([limits]);
  const unknown = new Set(Object.keys(own));
  for (const [name, spec] of namedLimits()) {
    let { value, origin } = derived(name, spec, facts);
    if (unknown.delete(name)) {
      const wanted = own[name] === "unlimited" ? NO_LIMIT : own[name];
      const reason = refusal(name, spec, wanted, facts);
      if (reason) refused.push({ name, reason });
      else [value, origin] = [wanted as number | boolean, "store"];
    }
    rows.push({ name, spec, value, origin });
    const path = name.split(".");
    let group = limits;
    for (const key of path.slice(0, -1)) groups.add(group = (group[key] ??= {}) as Record<string, unknown>);
    group[path.at(-1)!] = value;
  }
  for (const name of unknown) refused.push({ name, reason: "is not a limit (pnpm limits lists them)" });
  for (const group of groups) Object.freeze(group);
  return { limits: limits as unknown as StoreLimits, rows, refused };
}

/** The derived limits of each capacity on Cloudflare with D1, the least any store gets: for tests, the SDK's test harness and the promises to apps. A store reads `storeLimits()`. */
export const CAPACITY_LIMITS: Readonly<Record<Capacity, StoreLimits>> = /* @__PURE__ */ (() => Object.freeze({
  small: resolveLimits("small", factsOf("small")).limits,
  standard: resolveLimits("standard", factsOf("standard")).limits,
}))();

// ── This store ───────────────────────────────────────────────────────────

/** The deploy-time constants (`define` in the generated Wrangler config); absent means small, on Cloudflare. */
declare const __SCALIUS_CAPACITY__: Capacity | undefined;
declare const __SCALIUS_HOST__: Host | undefined;

export function deployedCapacity(): Capacity {
  const built = typeof __SCALIUS_CAPACITY__ === "undefined" ? undefined : __SCALIUS_CAPACITY__;
  return built !== undefined && CAPACITIES.includes(built) ? built : "small";
}

function deployedHost(): Host {
  const built = typeof __SCALIUS_HOST__ === "undefined" ? undefined : __SCALIUS_HOST__;
  return built !== undefined && Object.hasOwn(HOST_FACTS, built) ? built : "cloudflare";
}

/** What one store runs with: its database's facts, its own values, and what of those was refused. */
export interface LimitsOfStore {
  readonly database: StoreDatabase;
  readonly own: Readonly<Record<string, unknown>>;
  readonly refused: readonly RefusedLimit[];
  /** Its limits by capacity, worked out when first asked. */
  readonly resolved: Map<Capacity, StoreLimits>;
}

/** By capacity, database and text: worked out once, not at every request. */
const known = new Map<string, LimitsOfStore>();
const KNOWN_MAX = 100;

/**
 * The limits of a store bound to this database with these values of its own (the `SCALIUS_LIMITS` binding): the same
 * object for the same store. It runs on the derived values of those refused.
 */
export function limitsOf(store: { database: StoreDatabase; own?: string | undefined }): LimitsOfStore {
  const key = `${deployedCapacity()} ${store.database} ${store.own ?? ""}`;
  const found = known.get(key);
  if (found) return found;
  let own: Readonly<Record<string, unknown>> = {};
  let refused: readonly RefusedLimit[] = [];
  if (store.own) {
    try {
      own = parseOwnLimits(store.own);
      refused = resolveLimits(deployedCapacity(), factsOf(deployedCapacity(), store.database, deployedHost()), own).refused;
    } catch {
      refused = [{ name: "SCALIUS_LIMITS", reason: "is not a JSON object of limit names and values" }];
    }
  }
  const limits: LimitsOfStore = { database: store.database, own, refused, resolved: new Map() };
  if (known.size >= KNOWN_MAX) known.clear();
  known.set(key, limits);
  return limits;
}

/** Until an entrance says what its `env` gives, there are D1's facts, the tightest. */
let ofProcess: LimitsOfStore | undefined;
let ofWork: () => LimitsOfStore | undefined = () => undefined;
const current = (): LimitsOfStore => ofWork() ?? (ofProcess ??= limitsOf({ database: "d1" }));

/** Where the running work says which limits it was opened with (apps/api/src/runtime/open-store.ts). */
export function readLimitsFrom(read: () => LimitsOfStore | undefined): void {
  ofWork = read;
}

/** Calls one run makes: to the database, and to services outside the host. */
export interface RunCalls {
  database: number;
  outside: number;
}

/** Whether a run has room for all of these calls. Where a database call is itself an outside request, both share one allowance. */
export function fitsInRun(calls: RunCalls, facts: Facts = storeFacts()): boolean {
  if (facts.dbCallsPaidFrom === "outsideCallsPerRun") return calls.database + calls.outside <= facts.outsideCallsPerRun;
  return calls.database <= facts.dbCallsPerRun && calls.outside <= facts.outsideCallsPerRun;
}

/** This store's value of a limit, and the calls one unit of it makes. */
export function limitCost(name: string): { value: number; each: RunCalls } {
  const spec = [...namedLimits()].find(([known]) => known === name)?.[1];
  if (!spec || isChoice(spec)) throw new Error(`${name} is not a limit with a cost.`);
  const value = name.split(".").reduce<unknown>((group, key) => (group as Record<string, unknown>)[key], storeLimits()) as number;
  return { value, each: { database: spec.costs.dbCallsPerRun?.[1] ?? 0, outside: spec.costs.outsideCallsPerRun?.[1] ?? 0 } };
}

/** What this store may do. */
export function storeFacts(): Facts {
  return factsOf(deployedCapacity(), current().database, deployedHost());
}

/** Reads a `SCALIUS_LIMITS` value: a JSON object of limit names and values. Throws on anything else. */
export function parseOwnLimits(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("SCALIUS_LIMITS must be a JSON object of limit names and values.");
  return value as Record<string, unknown>;
}

/** The limits of whatever work does not say its own: for a test that calls a job without its entrance. Returns what is refused. */
export function startLimits(store: { database: StoreDatabase; own?: string | undefined }): readonly RefusedLimit[] {
  return (ofProcess = limitsOf(store)).refused;
}

/** What this store asked for and does not get, for the operator's readiness report. */
export function refusedLimits(): readonly RefusedLimit[] {
  return current().refused;
}

/** The limits this store runs with (read per call, never captured at module load). */
export function storeLimits(): StoreLimits {
  const capacity = deployedCapacity();
  const { own, resolved } = current();
  let limits = resolved.get(capacity);
  if (!limits) resolved.set(capacity, limits = resolveLimits(capacity, storeFacts(), own).limits);
  return limits;
}

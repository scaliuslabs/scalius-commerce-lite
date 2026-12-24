/**
 * How much one run and one day of this store may do.
 *
 * - `HOST_FACTS`: what a host allows at a capacity, each number with its source. When a vendor changes one, one number changes.
 * - `LIMITS`: what every limit means and costs. A limit's value is the most the facts pay for, between its floor and
 *   its ceiling; nothing here is picked per capacity.
 * - `SCALIUS_LIMITS`: a store's own values, checked against the facts (`resolveLimits`).
 *
 * The deploy picks the capacity (`--capacity`, scripts/capacity.mjs) and writes it as the build constant
 * `__SCALIUS_CAPACITY__`; without it the store is `small`, which fits every host. Code reads `storeLimits()` per call and
 * never branches on a capacity or host name. `pnpm limits` prints everything; docs/HOSTING.md explains it.
 */

export const CAPACITIES = ["small", "standard", "large"] as const;
/** `small`: a host that limits each run tightly. `standard`: normal hosting. `large`: raised limits, or own servers. */
export type Capacity = (typeof CAPACITIES)[number];

const NO_LIMIT = Number.POSITIVE_INFINITY;
const KIB = 1024;
const MIB = 1024 * KIB;

// ── Facts ────────────────────────────────────────────────────────────────

/** A run is one request, one scheduled run or one background job, with the work it does after its answer. */
export interface HostFacts {
  readonly cpuMsPerRun: number;
  /** Database calls; a batch is one. */
  readonly dbCallsPerRun: number;
  /** Requests to services outside the host. */
  readonly outsideCallsPerRun: number;
  /** Calls to the host's own services (storage, cache, other Workers). */
  readonly hostCallsPerRun: number;
  readonly memoryBytes: number;
  readonly databaseBytes: number;
  readonly dbRowsWrittenPerDay: number;
  readonly dbRowsReadPerDay: number;
  readonly requestsPerDay: number;
  readonly shortestScheduleMinutes: number;
  /** The CPU limit a deploy writes into the host's config; null where the host accepts none. */
  readonly cpuMsSetting: number | null;
  /** The host can load an app while the store runs. The running store asks its own bindings instead (`liveInstalls`). */
  readonly loadsApps: boolean;
}

export interface FactNote {
  readonly means: string;
  readonly source: string;
  readonly checked: string;
}

const WORKERS_LIMITS = "https://developers.cloudflare.com/workers/platform/limits/";
const D1_LIMITS = "https://developers.cloudflare.com/d1/platform/limits/";
const D1_PRICES = "https://developers.cloudflare.com/d1/platform/pricing/";
const CHECKED = "2026-12-25";

export const FACT_NOTES: Readonly<Record<keyof HostFacts, FactNote>> = {
  cpuMsPerRun: { means: "CPU time (ms) of one run", source: WORKERS_LIMITS, checked: CHECKED },
  dbCallsPerRun: {
    means: "database calls of one run (a batch is one); held below the published 1,000 (small) and 10,000 (standard) until a probe on a real account proves them",
    source: D1_LIMITS, checked: CHECKED,
  },
  outsideCallsPerRun: { means: "requests one run makes to outside services", source: WORKERS_LIMITS, checked: CHECKED },
  hostCallsPerRun: { means: "calls one run makes to the host's own services", source: WORKERS_LIMITS, checked: CHECKED },
  memoryBytes: { means: "memory of one running copy", source: WORKERS_LIMITS, checked: CHECKED },
  databaseBytes: { means: "largest database; writes fail past it", source: D1_LIMITS, checked: CHECKED },
  dbRowsWrittenPerDay: { means: "rows written a day; past it every write fails until 00:00 UTC", source: D1_PRICES, checked: CHECKED },
  dbRowsReadPerDay: { means: "rows read a day; past it every read fails until 00:00 UTC", source: D1_PRICES, checked: CHECKED },
  requestsPerDay: { means: "requests a day, for the whole account", source: WORKERS_LIMITS, checked: CHECKED },
  shortestScheduleMinutes: { means: "shortest time between two scheduled runs", source: "https://developers.cloudflare.com/workers/configuration/cron-triggers/", checked: CHECKED },
  cpuMsSetting: { means: "CPU limit the deploy writes into the config", source: WORKERS_LIMITS, checked: CHECKED },
  loadsApps: { means: "the host can load an app while the store runs", source: "https://developers.cloudflare.com/dynamic-workers/pricing/", checked: CHECKED },
};

const CLOUDFLARE_STANDARD: HostFacts = {
  cpuMsPerRun: 30_000,
  dbCallsPerRun: 1_000,
  outsideCallsPerRun: 10_000,
  hostCallsPerRun: 10_000,
  memoryBytes: 128 * MIB,
  databaseBytes: 10_000_000_000,
  dbRowsWrittenPerDay: NO_LIMIT,
  dbRowsReadPerDay: NO_LIMIT,
  requestsPerDay: NO_LIMIT,
  shortestScheduleMinutes: 1,
  cpuMsSetting: 30_000,
  loadsApps: true,
};

/** A host has a row for each capacity it can be. A new host is a new row here and an adapter for its services. */
export const HOST_FACTS = {
  cloudflare: {
    small: {
      cpuMsPerRun: 10,
      // Raise to 1,000 after the probe: the pages do not fully agree (D1's says 1,000 since 2026-12-23).
      dbCallsPerRun: 50,
      outsideCallsPerRun: 50,
      hostCallsPerRun: 1_000,
      memoryBytes: 128 * MIB,
      databaseBytes: 500_000_000,
      dbRowsWrittenPerDay: 100_000,
      dbRowsReadPerDay: 5_000_000,
      requestsPerDay: 100_000,
      shortestScheduleMinutes: 1,
      cpuMsSetting: null,
      loadsApps: false,
    },
    standard: CLOUDFLARE_STANDARD,
    large: { ...CLOUDFLARE_STANDARD, cpuMsPerRun: 300_000, cpuMsSetting: 300_000, dbCallsPerRun: 10_000 },
  },
} as const satisfies Record<string, Record<Capacity, HostFacts>>;

export type Host = keyof typeof HOST_FACTS;

// ── Costs ────────────────────────────────────────────────────────────────

/** The facts a limit is paid from. */
export type Resource = "cpuMsPerRun" | "dbCallsPerRun" | "outsideCallsPerRun" | "databaseBytes" | "dbRowsWrittenPerDay" | "dbRowsReadPerDay" | "requestsPerDay";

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
export interface Choice {
  readonly means: string;
  readonly when: (facts: HostFacts) => boolean;
  readonly from: string;
}

const limit = (spec: Limit): Limit => spec;
const choice = (spec: Choice): Choice => spec;

const TICK_TEST = "apps/api/src/maintenance-budget.test.ts";
const BUDGETS = "apps/api/src/testing/capacity-budgets.ts";

/**
 * Database calls a request keeps for itself: the platform's own around it (6)
 * and room (4). A tick keeps 35: its busiest maintenance job.
 */
const REQUEST = 10;
const TICK = 35;
/** What a maintenance job leaves the drains of its tick. */
const DRAINS = 15;
/** Calls of one order's whole status change with its stock, history and message. */
const ORDER_CHANGE = 28;

const TICK_WHY = "a larger share finishes no sooner: the next tick is a minute away";
const STATEMENT_WHY = "one statement binds at most 100 values";
const API_WHY = "the API contract accepts no more in one request";

// Built in a marked call, so a bundle that reads no limit carries none of the table (a buyer page, the dashboard).
export const LIMITS = /* @__PURE__ */ (() => ({
  sameOriginMedia: choice({
    means: "Photos are served from the store's own address, so a page's main photo reuses its connection. Each photo then costs a request; otherwise photos come straight from storage.",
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
      costs: { cpuMsPerRun: [6, 0.2] },
      from: `Estimate: about 0.2 ms each; the database calls do not grow with the count (${BUDGETS}, event-drain)`,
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
      costs: { dbCallsPerRun: [TICK, 12], outsideCallsPerRun: [30, 5] },
      from: `${BUDGETS}, notification-order-created`,
      floor: 1, ceiling: 20, ceilingWhy: TICK_WHY,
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
    pluginCronPerRun: limit({
      means: "Apps whose due scheduled job one tick runs.",
      costs: { dbCallsPerRun: [REQUEST, 30] },
      from: "Estimate: the claim, the host's own reads and about 20 calls of the app",
      floor: 1, ceiling: 25, ceilingWhy: "they run one after another inside a three-minute budget",
    }),
    recommendationProductsAfterWrite: limit({
      means: "Products whose recommendations a product save works out again right after it.",
      costs: { cpuMsPerRun: [5, 1], dbCallsPerRun: [35, 1], dbRowsReadPerDay: [900_000, 50 * 16_200] },
      from: `${BUDGETS}, admin-bulk-edit-20 (one call each); 16,200 rows read each (apps/api/src/testing/capacity-rows-read.ts). Estimate: 1 ms each, 50 saves a day`,
      floor: 1, ceiling: 40, ceilingWhy: "the daily round refreshes the rest",
    }),
    recommendationRotationPerRun: limit({
      means: "Products one step of the daily recommendation round visits.",
      costs: { cpuMsPerRun: [6, 1], dbCallsPerRun: [TICK, 1], dbRowsReadPerDay: [900_000, 63 * 16_200] },
      from: "As recommendationProductsAfterWrite, 63 steps a day",
      floor: 1, ceiling: 32, ceilingWhy: "a round of 3,000 products a day needs no more",
    }),
    nightlySoldRecommendationLimit: limit({
      means: "Products sold in the last day whose recommendations the nightly run works out again.",
      costs: { cpuMsPerRun: [5, 1], dbCallsPerRun: [25, 1] },
      from: `${BUDGETS}, cron-nightly. Estimate: 1 ms each`,
      floor: 1, ceiling: 200, ceilingWhy: "the daily round visits every product anyway",
    }),
    /** Fills the search text of rows that have none (older rows, and rows SQL wrote), last in the tick. */
    searchTextBackfill: {
      everyMinutes: limit({
        means: "Minutes between two slices of the search-text fill.",
        costs: { dbRowsWrittenPerDay: [88_000, 1_440 * 120] },
        from: "packages/core/src/search/index-write-budget.test.ts: a row costs about 12 rows written, a slice 120",
        floor: 1, ceiling: 1_440, ceilingWhy: "at least once a day", spacing: true,
      }),
      rows: limit({
        means: "Rows one slice of the search-text fill handles.",
        costs: { dbRowsWrittenPerDay: [88_000, 96 * 12] },
        from: "packages/core/src/search/index-write-budget.test.ts: 12 rows written each, 96 slices a day",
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
        costs: { dbRowsWrittenPerDay: [76_000, 1_440 * 250] },
        from: "packages/core/src/search/index-write-budget.test.ts: a day of slices spends indexWritesPerDay",
        floor: 1, ceiling: 1_440, ceilingWhy: "at least once a day", spacing: true,
      }),
      writes: limit({
        means: "Rows one slice of the search-index fill writes, about five for each row it changes.",
        costs: { cpuMsPerRun: [5, 0.02] },
        from: "Estimate: 0.1 ms a changed row",
        floor: 5, ceiling: 4_000, ceilingWhy: TICK_WHY,
      }),
      reads: limit({
        means: "Rows one slice of the search-index fill reads.",
        costs: { cpuMsPerRun: [6, 0.002], dbRowsReadPerDay: [4_000_000, 96] },
        from: "Estimate: 0.002 ms a row, 96 slices a day",
        floor: 1, ceiling: 20_000, ceilingWhy: TICK_WHY,
      }),
    },
    indexWritesPerDay: limit({
      means: "Rows a day all search-index work together may write, so it never takes the writes checkout needs.",
      costs: { dbRowsWrittenPerDay: [76_000, 1] },
      from: "packages/core/src/search/index-write-budget.test.ts: a day can pass it by at most about 950 rows",
      floor: 1, ceiling: NO_LIMIT, ceilingWhy: "",
    }),
    catalogRebuildChunk: limit({
      means: "Products one step of a catalogue rebuild works out.",
      costs: { cpuMsPerRun: [5.5, 0.05] },
      from: "Estimate: 0.05 ms each",
      floor: 1, ceiling: 900, ceilingWhy: "a step commits as one batch, which must end within 30 seconds",
    }),
    catalogRebuildChunksPerDrain: limit({
      means: "Rebuild steps one drain runs.",
      costs: { cpuMsPerRun: [5, 5], dbCallsPerRun: [TICK, REQUEST] },
      from: "Estimate: 10 database calls and 5 ms a step",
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
    bulkRunChunksPerDrain: limit({
      means: "Steps of 90 items of a bulk change one drain commits.",
      costs: { dbCallsPerRun: [29, 7] },
      from: `${BUDGETS}, bulk-run-chunk`,
      floor: 1, ceiling: 12, ceilingWhy: TICK_WHY,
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
      floor: 1, ceiling: 1_000, ceilingWhy: TICK_WHY,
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
    inventoryExpiryPerRun: limit({
      means: "Expired stock reservations one run releases.",
      costs: { dbCallsPerRun: [30, 5] },
      from: TICK_TEST,
      floor: 1, ceiling: 50, ceilingWhy: TICK_WHY,
    }),
    staleOrdersPerRun: limit({
      means: "Abandoned unpaid orders one run closes, giving back their stock and gift cards.",
      costs: { dbCallsPerRun: [15, 16] },
      from: `${TICK_TEST}, staleOrders`,
      floor: 1, ceiling: 25, ceilingWhy: TICK_WHY,
    }),
    digitalUploadsPerState: limit({
      means: "Unfinished and replaced digital files one run removes, of each.",
      costs: { dbCallsPerRun: [REQUEST + 16, 4] },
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
    retentionRowsPerDay: limit({
      means: "Rows of old order history deleted a day.",
      costs: { dbRowsWrittenPerDay: [94_000, 1] },
      from: "apps/api/src/sweep-rows-read.test.ts",
      floor: 1, ceiling: NO_LIMIT, ceilingWhy: "",
    }),
  },
  lists: {
    countCap: limit({
      means: "Rows a list counts for its total; past it the total reads \"N+\".",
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
  /** One request handles this many and hands back the rest, which the dashboard sends next. */
  bulkOrders: {
    confirm: limit({
      means: "Orders one request confirms.",
      costs: { cpuMsPerRun: [7, 0.1] },
      from: `${BUDGETS}, bulk-confirm (one batch for 30 orders). Estimate: 0.1 ms each`,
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
      costs: { cpuMsPerRun: [5, 1 / MIB] },
      from: "Estimate: 1 ms of checking a megabyte",
      floor: MIB, ceiling: 20 * MIB, ceilingWhy: "a file is read whole into memory", step: MIB, fixed: true,
    }),
    maxFiles: limit({
      means: "Files one answer holds.",
      costs: { cpuMsPerRun: [7, 1] },
      from: "Estimate: 1 ms a file at checkout",
      floor: 1, ceiling: 10, ceilingWhy: "a checkout form with more is not usable", fixed: true,
    }),
    stagedPerVisitor: limit({
      means: "Files one visitor can have waiting before they order.",
      costs: { dbRowsWrittenPerDay: [90_000, 500] },
      from: "Estimate: 5 rows written a file, 100 such visitors a day",
      floor: 1, ceiling: 60, ceilingWhy: "more is abuse, not shopping",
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
      costs: { dbCallsPerRun: [REQUEST + 8, 6] },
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
    messagesPerMinute: limit({
      means: "Emails, texts, staff notices and pushes one app sends a minute.",
      costs: { dbRowsWrittenPerDay: [40_000, 1_000] },
      from: `${BUDGETS}, notification-order-created (11 rows written). Estimate: at the cap for 100 minutes a day`,
      floor: 60, ceiling: 300, ceilingWhy: "faster is spam",
    }),
    runningJobs: limit({
      means: "Background jobs one app may have running at once.",
      costs: { dbCallsPerRun: [29, 7] },
      from: "As background.bulkRunChunksPerDrain: a tick moves each one step",
      floor: 3, ceiling: 10, ceilingWhy: "each waits for the others",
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
function passwordHash(facts: HostFacts): PasswordHashSpec {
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

/** The most (for a spacing, the least) the facts pay for, and the resource that ends it. */
function affordable(spec: Limit, facts: HostFacts): { value: number; by: Resource | null } {
  const step = spec.step ?? 1;
  let value = spec.spacing ? 0 : NO_LIMIT;
  let by: Resource | null = null;
  for (const [resource, [kept, each]] of Object.entries(spec.costs) as Array<[Resource, readonly [number, number]]>) {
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
export type LimitOrigin = Resource | "floor" | "ceiling" | "host" | "store";

function derived(name: string, spec: Limit | Choice, facts: HostFacts): { value: number | boolean; origin: LimitOrigin } {
  if (isChoice(spec)) return { value: spec.when(facts), origin: "host" };
  // A host that runs every job in one tick needs no tick a minute.
  if (name === "maintenance.sweepEveryMinutes") {
    return facts.dbCallsPerRun >= WHOLE_ROTATION_DB_CALLS ? { value: spec.ceiling, origin: "ceiling" } : { value: spec.floor, origin: "dbCallsPerRun" };
  }
  const { value, by } = affordable(spec, facts);
  if (value <= spec.floor) return { value: spec.floor, origin: value === spec.floor && by ? by : "floor" };
  if (value >= spec.ceiling) return { value: spec.ceiling, origin: "ceiling" };
  return { value, origin: by! };
}

const count = (value: number) => (value === NO_LIMIT ? "no limit" : value.toLocaleString("en-US", { maximumFractionDigits: 6 }));

/** Why a store cannot have `value` on this host, or null. */
function refusal(name: string, spec: Limit | Choice, value: unknown, facts: HostFacts): string | null {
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
  const [kept, each] = spec.costs[by]!;
  return `needs more than this host gives: ${FACT_NOTES[by].means.split(";")[0]} is ${count(facts[by])}, ${count(kept)} is kept for other work and each costs ${count(each)}, so ${spec.spacing ? "at least" : "at most"} ${count(pays)}`;
}

export interface LimitRow {
  readonly name: string;
  readonly spec: Limit | Choice;
  readonly value: number | boolean;
  readonly origin: LimitOrigin;
}
export interface RefusedLimit {
  readonly name: string;
  readonly reason: string;
}

/**
 * Every limit of a host, with the store's own values on top. `own` is a flat map of names to values
 * (`{"lists.countCap": 5000}`; `"unlimited"` where a limit has no ceiling). A value the host cannot carry is refused
 * with the reason and the derived one stays, so a wrong entry never stops a store.
 */
export function resolveLimits(capacity: Capacity, facts: HostFacts, own: Readonly<Record<string, unknown>> = {}): { limits: StoreLimits; rows: LimitRow[]; refused: RefusedLimit[] } {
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

/** The derived limits of each capacity on Cloudflare, for tests and the SDK's test harness: a store reads `storeLimits()`. */
export const CAPACITY_LIMITS: Readonly<Record<Capacity, StoreLimits>> = /* @__PURE__ */ (() => Object.freeze({
  small: resolveLimits("small", HOST_FACTS.cloudflare.small).limits,
  standard: resolveLimits("standard", HOST_FACTS.cloudflare.standard).limits,
  large: resolveLimits("large", HOST_FACTS.cloudflare.large).limits,
}))();

// ── This store ───────────────────────────────────────────────────────────

/** The deploy-time constant (`define` in the generated Wrangler config); absent means small. */
declare const __SCALIUS_CAPACITY__: Capacity | undefined;

export function deployedCapacity(): Capacity {
  const built = typeof __SCALIUS_CAPACITY__ === "undefined" ? undefined : __SCALIUS_CAPACITY__;
  return built !== undefined && CAPACITIES.includes(built) ? built : "small";
}

/** What this store's host allows. */
export function hostFacts(): HostFacts {
  return HOST_FACTS.cloudflare[deployedCapacity()];
}

/** Reads a `SCALIUS_LIMITS` value: a JSON object of limit names and values. Throws on anything else. */
export function parseOwnLimits(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("SCALIUS_LIMITS must be a JSON object of limit names and values.");
  return value as Record<string, unknown>;
}

let own: Readonly<Record<string, unknown>> = {};
let ownRefused: readonly RefusedLimit[] = [];
const resolved = new Map<Capacity, StoreLimits>();

/**
 * Takes the store's own limits from the `SCALIUS_LIMITS` binding, once as the Worker starts (a changed binding starts new
 * copies). Returns what was refused; the store runs on the derived values of those.
 */
export function useOwnLimits(text: string | undefined): readonly RefusedLimit[] {
  resolved.clear();
  own = {};
  ownRefused = [];
  if (!text) return ownRefused;
  try {
    own = parseOwnLimits(text);
  } catch {
    return ownRefused = [{ name: "SCALIUS_LIMITS", reason: "is not a JSON object of limit names and values" }];
  }
  return ownRefused = resolveLimits(deployedCapacity(), hostFacts(), own).refused;
}

/** What `useOwnLimits` refused, for the operator's readiness report. */
export function refusedLimits(): readonly RefusedLimit[] {
  return ownRefused;
}

/** The limits this store runs with (read per call, never captured at module load). */
export function storeLimits(): StoreLimits {
  const capacity = deployedCapacity();
  let limits = resolved.get(capacity);
  if (!limits) resolved.set(capacity, limits = resolveLimits(capacity, hostFacts(), own).limits);
  return limits;
}

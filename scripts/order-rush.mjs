#!/usr/bin/env node
// How many real orders a second does the store take on this PostgreSQL? Anybody can ask, and ask again.
//
//   node scripts/order-rush.mjs --postgres <url> --orders-for 60 --buyers 200 --products spread --processes 6
//   node scripts/order-rush.mjs --postgres <url> --orders-for 60 --buyers 200 --products one --processes 6
//
// An order here is the product's own: a new buyer's browser quotes a cart, places the order, and the work after the
// answer is done (the event, the app that listens to it, the buyer's email). Give an empty database: the first run
// builds the store in it, later runs sell from the same shelves. A hosted database far away is fine: a transaction
// goes out whole and connections are reused, so the distance costs each buyer time and the database none; give more
// --buyers there, and the database's direct address, not its pooler's. Several --postgres share the buyers and the processes between them.
//
//   --postgres <url>       a postgres:// address, or the name of an environment variable that holds one
//   --orders-for <seconds> how long orders are counted, after WARM_UP_SECONDS of warming up
//   --buyers <n>           buyers at once; each starts again when served
//   --products spread|one  every buyer another of 4,000 products, or everybody the same one
//   --processes <n>        Node processes the buyers run in
//   --lines <n>            products in a cart (1)
//   --stock <n>            units of each product on the shelf (1,000,000). Fewer than the buyers want: the rest must
//                          hear it is sold out, and none may be sold twice
//   --connections <n>      connections to each database (twice its buyers, at most 100)
//   --trips one|store      a transaction in one trip (order-rush-connection.ts), or the store's own transport
//   --plans new|kept       PostgreSQL plans every statement anew (new), or once a connection (kept: named statements)
//   --json <file>          where the result goes (order-rush-<time>.json in the system's temporary folder)
//   --fresh                build the store again in a database this tool prepared
//   --any-store            use a store this tool did not prepare. It gets made-up orders: only ever a copy
//
// Exit code 1: an order was lost, a book did not add up, or a buyer was refused for another reason than sold out.

import { execFileSync, fork } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { cpus, loadavg, platform, release, tmpdir, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import pg from "pg";
import { checkBooks, emptyDatabase, fillShelves, lookAt, markPrepared, OWN_SETTINGS, PRODUCTS, refusal, RUN, shelfCount, sizes } from "./order-rush-shop.mjs";

const root = resolve(import.meta.dirname, "..");
const WARM_UP_SECONDS = 5;

const NUMBERS = { "--orders-for": "seconds", "--buyers": "buyers", "--processes": "processes", "--lines": "lines", "--stock": "stock", "--connections": "connections" };

export function parseArgs(argv, env = process.env) {
  const options = { urls: [], seconds: null, buyers: null, products: "spread", processes: null, lines: 1, stock: 1_000_000, connections: null, trips: "one", plans: "new", json: null, fresh: false, anyStore: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => argv[(index += 1)] ?? "";
    if (NUMBERS[arg]) {
      options[NUMBERS[arg]] = Number(value());
      if (!Number.isSafeInteger(options[NUMBERS[arg]]) || options[NUMBERS[arg]] < 1) throw new Error(`${arg} is a whole number of at least 1`);
    } else if (arg === "--postgres") {
      const given = value();
      const url = /^\w+$/.test(given) ? env[given] ?? "" : given;
      if (!/^postgres(ql)?:\/\/[^/]+\/.+/.test(url)) throw new Error("--postgres is a postgres:// address that names a database, or an environment variable that holds one");
      options.urls.push(url);
    } else if (arg === "--products" || arg === "--trips" || arg === "--plans") {
      const allowed = { "--products": ["spread", "one"], "--trips": ["one", "store"], "--plans": ["new", "kept"] }[arg];
      options[arg.slice(2)] = value();
      if (!allowed.includes(options[arg.slice(2)])) throw new Error(`${arg} is ${allowed.join(" or ")}`);
    } else if (arg === "--json") options.json = resolve(value());
    else if (arg === "--fresh") options.fresh = true;
    else if (arg === "--any-store") options.anyStore = true;
    else throw new Error(`Unknown option ${arg}`);
  }
  for (const flag of ["--orders-for", "--buyers", "--processes"]) if (options[NUMBERS[flag]] === null) throw new Error(`${flag} is missing`);
  if (options.urls.length === 0) throw new Error("--postgres is missing");
  if (options.processes % options.urls.length !== 0) throw new Error(`Give every database as many processes: --processes ${options.urls.length}, or a multiple of it`);
  if (options.buyers < options.processes) throw new Error("Give at least one buyer for each process");
  if (options.fresh && options.anyStore) throw new Error("--fresh rebuilds only a store this tool prepared: it does not go with --any-store");
  return options;
}

const say = (value) => (value === null ? "-" : value.toLocaleString("en-US"));

export function percentile(sorted, share) {
  return sorted.length === 0 ? null : sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)];
}

const latency = (values) => {
  const sorted = values.toSorted((a, b) => a - b);
  return Object.fromEntries([["p50", 0.5], ["p95", 0.95], ["p99", 0.99]].map(([name, share]) => [name, percentile(sorted, share) === null ? null : Math.round(percentile(sorted, share))]));
};

/**
 * What held the rate down: the client, when its processes or its machine had no time left. When the database had less
 * to do than it could have been given: the store, whose transactions lost races and waited before they ran again, or
 * the buyers, too few for a way this long. Else the database.
 */
export function limitOf({ ordersPlaced, retries, processesBusy, machineBusy, processorMsAnOrder, cores, local, atWork, buyers, connections }) {
  const most = `At ${processorMsAnOrder} ms of processor an order it can place about ${say(Math.floor((cores * 1_000) / processorMsAnOrder))} a second`;
  if (machineBusy >= 0.95) {
    return { limit: "client", say: local
      ? "This machine was the limit: it was full, and the database runs on it too. The rate is a floor."
      : `The client was the limit: its machine was full. ${most}. Run from a larger one: the database can take more.` };
  }
  if (processesBusy >= 0.85) return { limit: "client", say: `The client was the limit: its processes were ${Math.round(processesBusy * 100)}% busy. Add --processes: the database can take more.` };
  const couldWork = Math.min(buyers, connections);
  if (atWork < couldWork * 0.5 && retries > ordersPlaced) return { limit: "races", say: `Lost races were the limit: ${say(retries)} transactions ran again for ${say(ordersPlaced)} orders, and the buyers waited in between. More buyers would lose more.` };
  if (atWork < couldWork * 0.5) return { limit: "buyers", say: `The buyers were the limit: the database worked on ${atWork} of the ${couldWork} calls it could have had at once. Add --buyers.` };
  if (connections < buyers) return { limit: "database", say: `The database was the limit with ${connections} connections, all of them busy. If its processor had time left, add --connections.` };
  return { limit: "database", say: "The database was the limit: more buyers or processes would not add orders." };
}

/** SQLSTATEs of a lost race, which the store runs again for. */
const CONFLICTS = ["40001", "40P01"];

/** Everything the report says of the orders, from what the buyers and the database's own counters recorded. */
export function summarize({ outcomes, from, until, activeMs, asked, refused }) {
  const placed = outcomes.filter(({ order }) => order);
  const counted = placed.filter(({ at }) => at >= from && at < until);
  const refusals = {};
  for (const { refusal: reason, soldOut } of outcomes) if (reason && !soldOut) refusals[reason] = (refusals[reason] ?? 0) + 1;
  const orders = placed.length;
  const each = (total, digits = 1) => (orders === 0 ? null : Number((total / orders).toFixed(digits)));
  return {
    ordersPerSecond: Number(((counted.length * 1_000) / (until - from)).toFixed(1)),
    ordersCounted: counted.length,
    ordersPlaced: orders,
    failed: Object.values(refusals).reduce((sum, times) => sum + times, 0),
    soldOut: outcomes.filter(({ soldOut }) => soldOut).length,
    refusals,
    retries: Object.entries(refused).filter(([name]) => CONFLICTS.includes(name.slice(0, 5))).reduce((sum, [, times]) => sum + times, 0),
    databaseRefused: refused,
    milliseconds: {
      order: latency(counted.map(({ quoteMs, placeMs }) => quoteMs + placeMs)),
      quote: latency(counted.map(({ quoteMs }) => quoteMs)),
      place: latency(counted.map(({ placeMs }) => placeMs)),
      afterAnswer: latency(counted.map(({ afterMs }) => afterMs)),
    },
    anOrder: {
      databaseMs: each(activeMs),
      calls: each(asked.calls),
      statements: each(asked.statements),
    },
  };
}

/** How long a database has worked on statements, their waits included, since its counters began. */
async function counters(client) {
  const { rows: [row] } = await client.query("SELECT active_time AS active, xact_rollback AS rollbacks, deadlocks FROM pg_stat_database WHERE datname = current_database()");
  return { activeMs: Number(row.active), rollbacks: Number(row.rollbacks), deadlocks: Number(row.deadlocks) };
}

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

/** The same once every closed connection has reported (a pooler's do so when they fall idle). */
async function settledCounters(client) {
  let last = await counters(client);
  for (let round = 0; round < 12; round += 1) {
    await pause(1_000);
    const next = await counters(client);
    if (next.activeMs - last.activeMs < 50) return next;
    last = next;
  }
  return last;
}

/** Milliseconds to the database and back. */
async function roundTrip(client) {
  let best = Infinity;
  for (let round = 0; round < 7; round += 1) {
    const started = performance.now();
    await client.query("SELECT 1");
    best = Math.min(best, performance.now() - started);
  }
  return Number(best.toFixed(1));
}

/** The API Worker and the buyers as one file, with order-rush-connection.ts for the store's own transport. */
async function bundleBuyers(folder) {
  const own = join(root, "scripts", "order-rush-connection.ts");
  await build({
    entryPoints: [join(root, "scripts", "order-rush-buyers.ts")],
    outfile: join(folder, "buyers.mjs"),
    bundle: true, format: "esm", platform: "node", target: "node24", sourcemap: "linked", logLevel: "silent",
    loader: { ".txt": "text" },
    external: ["pg-native", "pg-cloudflare"],
    banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
    plugins: [{
      name: "order-rush",
      setup(bundler) {
        bundler.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "workers", namespace: "order-rush" }));
        bundler.onLoad({ filter: /.*/, namespace: "order-rush" }, () => ({
          contents: "export const env = {}; class Entry { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export { Entry as WorkerEntrypoint, Entry as DurableObject, Entry as RpcTarget, Entry as WorkflowEntrypoint };",
        }));
        bundler.onResolve({ filter: /\/postgres-native$/ }, ({ importer }) => (importer === own ? undefined : { path: own }));
      },
    }],
  });
  return join(folder, "buyers.mjs");
}

/** A child's next message of this kind; its death is an error. */
const heard = (child, kind) => new Promise((done, failed) => {
  const listen = (message) => { if (message.kind === kind) { child.off("message", listen); done(message); } };
  child.on("message", listen);
  child.once("exit", (code, signal) => failed(new Error(`A buyers' process ended early (${signal ?? code}).`)));
});

const processorTime = () => cpus().reduce((sum, { times }) => ({ idle: sum.idle + times.idle, all: sum.all + times.user + times.nice + times.sys + times.irq + times.idle }), { idle: 0, all: 0 });
/** What of the shell a buyers' process gets: Node's and PostgreSQL's settings only, so a run is the same in everybody's. */
const childEnv = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(PATH|HOME|TZ|PG|NODE_)/.test(name))), NODE_ENV: "production" });
const place = (url) => { const { host, pathname } = new URL(url); return `${host}${pathname}`; };
const commit = () => {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  try { return `${git("rev-parse", "HEAD")}${git("status", "--porcelain", "--untracked-files=no") ? " with changes" : ""}`; } catch { return "unknown"; }
};

/** Opens each database into `stores`, builds the store where there is none, and fills the shelves. Nothing is written before all are fit. */
async function openStores(options, stores) {
  // tsx is a dependency of the database package, not of the root.
  const { tsImport } = await import(pathToFileURL(createRequire(join(root, "packages/database/package.json")).resolve("tsx/esm/api")).href);
  const { schemaDigest, createSchema, openShop } = await tsImport("./order-rush-prepare.ts", import.meta.url);
  const digest = await schemaDigest();
  for (const url of options.urls) {
    const client = new pg.Client({ connectionString: url, keepAlive: true });
    await client.connect();
    const store = { url, client, place: place(url) };
    stores.push(store);
    // A lost connection fails the next question asked on it.
    client.on("error", () => undefined);
    if (Number((await client.query("SHOW server_version_num")).rows[0].server_version_num) < 140_000) throw new Error(`${place(url)}: PostgreSQL 14 or newer is needed.`);
    store.found = await lookAt(client);
    const refused = refusal(store.found, digest, options);
    if (refused) throw new Error(`${store.place}: ${refused}`);
  }
  for (const { url, client, found, place: name } of stores) {
    if (options.fresh && found.tables > 0) await emptyDatabase(client);
    const own = options.fresh || found.tables === 0;
    if (own) {
      console.log(`Building the store in ${name}.`);
      await createSchema(client);
      await client.query(OWN_SETTINGS);
    }
    await openShop(url, { own, listening: !own && found.listening });
    if (own) await markPrepared(client, digest);
    await fillShelves(client, options.stock);
  }
}

/** The connections each process opens to every database. */
async function connectionsEach(options, stores) {
  let most = options.connections ?? Math.min(100, 2 * Math.floor(options.buyers / stores.length));
  for (const { client, url } of stores) {
    const { rows: [row] } = await client.query("SELECT current_setting('max_connections')::int - (SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend') AS free");
    const beside = stores.filter((store) => new URL(store.url).host === new URL(url).host).length;
    const room = Math.floor((Number(row.free) * 0.8) / beside);
    if (options.connections > room) throw new Error(`${place(url)}: the server has room for ${room} connections, not ${options.connections}.`);
    most = Math.min(most, room);
  }
  return Math.max(1, Math.floor((most * stores.length) / options.processes));
}

/** What each statement at work waits for; a wait for another transaction names the table that is written. */
const WAITS_SQL = `SELECT CASE WHEN wait_event IS NULL THEN 'nothing: on the processor' WHEN wait_event_type = 'Lock'
    THEN 'another transaction, to write ' || coalesce(substring(query FROM '(?i)(?:insert into|update|delete from) "?(\\w+)'), wait_event) ELSE wait_event_type || ' ' || wait_event END AS event, count(*) AS n
  FROM pg_stat_activity WHERE datname = current_database() AND state = 'active' AND backend_type = 'client backend' AND pid <> pg_backend_pid() GROUP BY 1`;

/** Counts them once a second. */
function watchWaits(client) {
  const waits = {};
  const timer = setInterval(() => {
    client.query(WAITS_SQL)
      .then(({ rows }) => { for (const { event, n } of rows) waits[event] = (waits[event] ?? 0) + Number(n); }, () => undefined);
  }, 1_000);
  return () => {
    clearInterval(timer);
    const seen = Object.values(waits).reduce((sum, n) => sum + n, 0);
    return Object.fromEntries(Object.entries(waits).toSorted(([, a], [, b]) => b - a).slice(0, 6).map(([event, n]) => [event, Number((n / seen).toFixed(2))]));
  };
}

async function rush(options, stores, bundle) {
  const run = `${RUN}${Date.now().toString(36)}`;
  const connections = await connectionsEach(options, stores);
  for (const store of stores) {
    store.connections = (connections * options.processes) / stores.length;
    store.roundTripMs = await roundTrip(store.client);
    store.shelf = await shelfCount(store.client);
    store.sizeBefore = await sizes(store.client);
    store.before = await settledCounters(store.client);
  }
  // Process by process around the databases, and buyer by buyer around the processes.
  const children = Array.from({ length: options.processes }, () => fork(bundle, [], { execArgv: ["--enable-source-maps"], serialization: "advanced", env: childEnv() }));
  try {
    await Promise.all(children.map(async (child, index) => {
      const ready = heard(child, "ready");
      child.send({ kind: "plan", plan: {
        run, url: stores[index % stores.length].url, buyers: Math.floor((options.buyers + options.processes - 1 - index) / options.processes), connections, trips: options.trips, plans: options.plans, lines: options.lines, products: options.products === "one" ? 1 : PRODUCTS,
      } });
      await ready;
    }));
    const from = Date.now() + WARM_UP_SECONDS * 1_000;
    const until = from + options.seconds * 1_000;
    const waits = stores.map(({ client }) => watchWaits(client));
    const reports = Promise.all(children.map((child) => heard(child, "done")));
    // A process that dies ends the run at once.
    const orDeath = (ms) => Promise.race([pause(ms), reports]);
    for (const child of children) child.send({ kind: "go", rampMs: 1_000, from, until });
    await orDeath(from - Date.now());
    const idle = processorTime();
    await orDeath(until - Date.now());
    const busy = processorTime();
    for (const [index, stop] of waits.entries()) stores[index].waits = stop();
    return { run, from, until, machineBusy: 1 - (busy.idle - idle.idle) / (busy.all - idle.all), reports: await reports };
  } finally {
    for (const child of children) if (child.connected) child.disconnect();
  }
}

const sum = (values) => values.reduce((total, value) => total + value, 0);
/** The records' counts added up by name, the largest first. */
export function addUp(records) {
  const total = {};
  for (const [name, times] of records.flatMap(Object.entries)) total[name] = (total[name] ?? 0) + times;
  return Object.fromEntries(Object.entries(total).toSorted(([, a], [, b]) => b - a));
}
const LOCAL = ["localhost", "127.0.0.1", "[::1]"];

/** One whole run: the stores opened, the rush, the books. */
export async function orderRush(options) {
  const folder = mkdtempSync(join(tmpdir(), "order-rush-"));
  const stores = [];
  try {
    const bundle = await bundleBuyers(folder);
    await openStores(options, stores);
    const { run, from, until, machineBusy, reports } = await rush(options, stores, bundle);
    const outcomes = reports.flatMap((report) => report.outcomes);
    const databases = [];
    let activeMs = 0;
    for (const [index, store] of stores.entries()) {
      const after = await settledCounters(store.client);
      const placed = reports.filter((_, process) => process % stores.length === index).flatMap((report) => report.outcomes).filter(({ order }) => order);
      const counted = placed.filter(({ at }) => at >= from && at < until);
      const worked = after.activeMs - store.before.activeMs;
      activeMs += worked;
      databases.push({
        place: store.place, roundTripMs: store.roundTripMs, connections: store.connections, orders: placed.length,
        // Calls it worked on at once, over the counted seconds (Little's law).
        atWork: placed.length === 0 ? 0 : Number(((worked / placed.length) * (counted.length / (until - from))).toFixed(1)),
        waitedFor: store.waits, deadlocks: after.deadlocks - store.before.deadlocks, rollbacks: after.rollbacks - store.before.rollbacks,
        books: await checkBooks(store.client, { run, answered: placed.map(({ order }) => order), before: store.shelf }),
        sizeBefore: store.sizeBefore, sizeAfter: await sizes(store.client),
      });
    }
    const result = summarize({ outcomes, from, until, activeMs, asked: addUp(reports.map(({ asked }) => asked)), refused: addUp(reports.map(({ refused }) => refused)) });
    const client = {
      machine: `${cpus()[0]?.model ?? "unknown processor"}, ${cpus().length} cores, ${Math.round(totalmem() / 2 ** 30)} GB, ${platform()} ${release()}, Node ${process.version}`,
      load: Number(loadavg()[0].toFixed(1)),
      machineBusy: Number(machineBusy.toFixed(2)),
      processesBusy: Number((sum(reports.map(({ busy }) => busy)) / reports.length).toFixed(2)),
      processorMsAnOrder: Number((sum(reports.map(({ cpuMs }) => cpuMs)) / Math.max(1, result.ordersCounted)).toFixed(1)),
      largestProcessMb: Math.max(...reports.map(({ rssMb }) => rssMb)),
    };
    const { urls: _addresses, json: _file, ...asked } = options;
    return {
      date: new Date(from).toISOString(),
      commit: commit(),
      run,
      options: { ...asked, databases: stores.length, warmUpSeconds: WARM_UP_SECONDS },
      ...limitOf({
        ...result, ...client, cores: cpus().length, buyers: options.buyers, local: options.urls.some((url) => LOCAL.includes(new URL(url).hostname)),
        atWork: Number(sum(databases.map(({ atWork }) => atWork)).toFixed(1)), connections: sum(databases.map(({ connections }) => connections)),
      }),
      ...result,
      afterTheAnswer: { ...addUp(reports.map(({ outside }) => outside)), eventsWaiting: sum(databases.map(({ books }) => books.eventsWaiting)) },
      client,
      databases,
      // What the store logged meanwhile.
      notes: Object.fromEntries(Object.entries(addUp(reports.map(({ notes }) => notes))).slice(0, 20)),
    };
  } finally {
    await Promise.all(stores.map(({ client }) => client.end().catch(() => undefined)));
    rmSync(folder, { recursive: true, force: true });
  }
}

export const passed = (result) => result.failed === 0 && result.databases.every(({ books }) => books.lines.every(({ ok }) => ok));

export function render(result) {
  const { options, milliseconds, anOrder, client, databases } = result;
  const line = (name, { p50, p95, p99 }) => `  ${name.padEnd(28)} p50 ${say(p50)} ms, p95 ${say(p95)} ms, p99 ${say(p99)} ms`;
  return [
    `${say(result.ordersPerSecond)} orders a second for ${options.seconds} s: ${options.buyers} buyers, ${options.products === "one" ? "all on one product" : `${say(PRODUCTS)} products`}, ${options.lines} to a cart, ${options.processes} processes.`,
    result.say,
    "",
    line("quote and order, as waited", milliseconds.order),
    line("the order alone", milliseconds.place),
    line("work after the answer", milliseconds.afterAnswer),
    "",
    `  ${say(result.ordersPlaced)} orders placed with the warm-up, ${say(result.failed)} failed, ${say(result.soldOut)} told it was sold out, ${say(result.retries)} transactions retried.`,
    `  An order: ${say(anOrder.databaseMs)} ms of database time with its waits, ${say(anOrder.calls)} calls, ${say(anOrder.statements)} statements; ${say(client.processorMsAnOrder)} ms of the client's processor${result.soldOut + result.failed > 0 ? " (what the refused cost is in it)" : ""}.`,
    ...(Object.keys(result.databaseRefused).length > 0 ? [`  The database refused: ${Object.entries(result.databaseRefused).slice(0, 6).map(([code, times]) => `${code} ${say(times)} times`).join(", ")}.`] : []),
    ...Object.entries(result.refusals).map(([reason, times]) => `  ${times} refused: ${reason}`),
    ...databases.flatMap((database) => [
      "",
      `${database.place}: PostgreSQL ${database.sizeAfter.server}, ${database.roundTripMs} ms away, ${database.connections} connections, ${database.atWork} calls at work at once.`,
      `  They waited for: ${Object.entries(database.waitedFor).map(([event, share]) => `${event} ${Math.round(share * 100)}%`).join(", ") || "-"}`,
      ...database.books.lines.map(({ rule, expected, found, ok }) => `  ${ok ? "ok   " : "WRONG"} ${rule} (${say(found)}${ok ? "" : `, expected ${say(expected)}`})`),
    ]),
  ].join("\n");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const result = await orderRush(options);
    const file = options.json ?? join(tmpdir(), `order-rush-${result.date.replace(/\W/g, "-")}.json`);
    writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
    console.log(`\n${render(result)}\n\n${file}`);
    process.exitCode = passed(result) ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}

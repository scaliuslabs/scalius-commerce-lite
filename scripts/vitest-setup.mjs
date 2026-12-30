// Unit tests stub `globalThis.fetch` on purpose (`vi.stubGlobal`) and expect
// host code to reach the stub. The bundled loader's egress guard otherwise
// keeps the fetch captured at module load and locks the property; this flag
// (read once when that module loads) lets it follow the stub instead. A test
// of the real behaviour deletes the flag in `vi.hoisted`.
Reflect.set(globalThis, Symbol.for("scalius.plugins.ambientHostFetch"), true);

// A refusal whose code declares the details apps read (APP_ERROR_CODES) and
// whose producer sends another shape throws where it is made, so every test
// that drives a producer holds it to the sealed shape (production logs it).
Reflect.set(globalThis, Symbol.for("scalius.appErrorDetails.strict"), true);

// The dashboard has no time zone until its session read names the store's
// (apps/admin-v2/src/lib/store-time-zone.ts); its unit tests start in this one.
Reflect.set(globalThis, Symbol.for("scalius.test.storeTimeZone"), "Asia/Dhaka");

// Background work handed to a test execution context (scripts/test-background.mjs) never outlives its file: a file
// that ends with such work still pending, or rejected, fails (its logs would land after the file, and at the worker's
// teardown fail a green run).
import { availableParallelism, loadavg } from "node:os";
import { afterAll, beforeAll, inject, vi } from "vitest";
import { unsettledBackground } from "./test-background.mjs";
// An assertion that fails and is swallowed fails its test (see the file).
import "./test-swallowed.mjs";
import { childEntries, installRecorder, newChildLog, RECORD_DIR, recordNativeReaders, recorderState, ROOT, runState } from "./test-read-recorder.mjs";

// With twice as much work as processors a test takes twice as long: its limit (vitest.config.ts) follows.
const load = loadavg()[0] / availableParallelism();
if (load > 1) {
  const { testTimeout, hookTimeout } = Reflect.get(globalThis, "__vitest_worker__").config;
  vi.setConfig({ testTimeout: Math.ceil(testTimeout * load), hookTimeout: Math.ceil(hookTimeout * load) });
}

// `vi.waitFor` gives up after one second of real time unless a call says otherwise, and on a busy machine a part
// loaded on demand takes longer. A wait ends the moment its check holds, so only a real failure takes this long.
const WAIT_LIMIT = 30_000;
for (const name of ["waitFor", "waitUntil"]) {
  const wait = vi[name];
  if (wait.patient) continue;
  vi[name] = Object.assign((check, options) => wait(check, { timeout: WAIT_LIMIT, ...(typeof options === "number" ? { timeout: options } : options) }), { patient: true });
}

// What this test file reads with fs, the packages it loads and what the processes it
// spawns read join Vitest's per-file dependency record (scripts/test-read-recorder.mjs),
// which `pnpm test:affected` selects by. Registered first, so it runs after every other
// afterAll of the file. A reused worker (`isolate: false`) records the reads of all its
// files so far: a module evaluated once reads once.
// Code a component asked for by `import()` and nobody awaited may still be on its way when the file's last test is
// done: on a busy machine the environment was gone first, and a run in which every test passed failed. The file waits.
afterAll(async () => {
  vi.useRealTimers();
  await Promise.race([vi.dynamicImportSettled(), new Promise((resolve) => setTimeout(resolve, 10_000).unref())]);
});

const recorder = recorderState();
recorder.run ??= inject("scaliusRecordRun") ?? runState(recorder);
installRecorder({ log: recorder.log ?? newChildLog(recorder) });
const failed = (task) => task.result?.state === "fail" || (task.tasks ?? []).some(failed);
// eslint-disable-next-line no-empty-pattern -- Vitest reads the first parameter as a fixture pattern.
afterAll(({}, file) => {
  const worker = Reflect.get(globalThis, "__vitest_worker__");
  const dependencies = worker?.dependencies;
  if (!(dependencies instanceof Set)) {
    if (worker && worker.config?.experimental?.recordDependencies !== true) return;
    throw new Error("Vitest no longer exposes the per-file dependency set (__vitest_worker__.dependencies) that scripts/test-read-recorder.mjs adds this file's reads to; update the recorder for this Vitest version.");
  }
  if (!recorder.run) return;
  for (const entry of childEntries(recorder.log)) recorder.entries.add(entry);
  if (worker.filepath) recordNativeReaders(worker.filepath, recorder);
  const record = (entry) => dependencies.add(entry === "" ? ROOT : `${ROOT}/${entry}`);
  for (const entry of recorder.entries) record(entry);
  record(`${RECORD_DIR}/commit/${recorder.run.commit}`);
  for (const path of recorder.run.dirty) record(`${RECORD_DIR}/dirty/${path}`);
  if (worker.environment?.name) record(`${RECORD_DIR}/env/${worker.environment.name}`);
  record(`${RECORD_DIR}/time/${Date.now()}`);
  if (!Array.isArray(file?.tasks)) throw new Error("Vitest no longer hands an afterAll hook its file; update the failure record in scripts/vitest-setup.mjs.");
  if (failed(file)) record(`${RECORD_DIR}/failed/1`);
});

beforeAll(() => { unsettledBackground(); });
afterAll(async () => {
  // A task that is about to land gets a few turns of the event loop.
  for (let turn = 0; turn < 3; turn += 1) await new Promise((done) => setTimeout(done, 0));
  const { pending, rejected } = unsettledBackground();
  if (pending > 0 || rejected.length > 0) {
    throw new Error(`background work handed to waitUntil was ${pending > 0 ? `still pending (${pending})` : ""}${pending > 0 && rejected.length > 0 ? " and " : ""}${rejected.length > 0 ? `rejected (${rejected.length}: ${String(rejected[0].error).slice(0, 200)})` : ""} at the file's end: settle it (settleTestBackground) before the test's database closes`);
  }
});

// `SCALIUS_TEST_SHADOW=postgres|turso` (pnpm test:shadow): every node:sqlite test database replays its statements
// on that engine (packages/database/src/testing/shadow.ts); a test whose statements differ there fails after it.
if (process.env.SCALIUS_TEST_SHADOW) {
  const { afterEach } = await import("vitest");
  const shadow = await import("../packages/database/src/testing/shadow.ts");
  const report = async () => {
    const { mismatches, notes, replayed } = await shadow.settleShadows();
    if (process.env.SCALIUS_TEST_SHADOW_REPORT) {
      const { appendFileSync } = await import("node:fs");
      const lines = [...mismatches.map((entry) => ({ type: "mismatch", ...entry })), ...notes.map((entry) => ({ type: "note", ...entry }))];
      lines.push({ type: "replayed", count: replayed, file: Reflect.get(globalThis, "__vitest_worker__")?.filepath });
      appendFileSync(process.env.SCALIUS_TEST_SHADOW_REPORT, lines.map((line) => JSON.stringify(line, (_, value) => typeof value === "bigint" ? `${value}n` : value)).join("\n") + "\n");
    }
    if (mismatches.length > 0) throw new Error(mismatches.map(shadow.formatShadowMismatch).join("\n\n"));
  };
  // A test that writes ten thousand rows waits here for each of them to cross a connection.
  const limit = 900_000;
  afterEach(report, limit);
  afterAll(async () => {
    await report();
    await shadow.closeShadows();
  }, limit);
}

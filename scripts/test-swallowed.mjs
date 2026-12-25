// An assertion that fails where the code under test catches it (in a fake provider, fetch, queue, hook or
// listener), or in a promise nobody awaits, fails nothing: the test stays green and proves nothing. This notes
// every assertion that fails and fails the test it happened in, unless that failure already did.
//
// A guard in a fake ("no request goes here") says so with `throw expect.unreachable(message)`, never a plain
// Error: product code that treats any throw as a failed send would swallow that one unseen.
import { AsyncLocalStorage } from "node:async_hooks";
import { afterAll, afterEach, chai, expect, vi } from "vitest";

const KEY = Symbol.for("scalius.test.swallowedAssertions");
/** One per worker: a shared graph (`isolate: false`) keeps one `expect` for all its files. */
const state = globalThis[KEY] ??= { failures: [], retrying: new AsyncLocalStorage(), wrapped: new WeakSet() };

function note(error) {
  // Code that asks again until it holds: its failed tries are the point (`vi.waitFor`, Testing Library's `waitFor`).
  if (state.retrying.getStore() || /@testing-library/.test(String(error?.stack))) return;
  if (!state.failures.includes(error)) state.failures.push(error);
}

/** Wraps `owner[name]` so that what it throws is noted before it goes on. */
function watch(owner, name) {
  const call = owner[name];
  if (typeof call !== "function" || state.wrapped.has(call)) return;
  const watched = function (...args) {
    try {
      return call.apply(this, args);
    } catch (error) {
      // `expect.poll` asks again too.
      if (!(this instanceof chai.Assertion && chai.util.flag(this, "poll"))) note(error);
      throw error;
    }
  };
  state.wrapped.add(watched);
  Object.defineProperty(owner, name, { ...Object.getOwnPropertyDescriptor(owner, name), value: Object.assign(watched, call) });
}

const matchers = chai.Assertion.prototype;
// An inline snapshot finds its place in the test file by its caller, which a wrapper would be for every one of them.
const PLACED = new Set(["constructor", "toMatchInlineSnapshot", "toThrowErrorMatchingInlineSnapshot"]);
for (const [name, { value, writable, configurable }] of Object.entries(Object.getOwnPropertyDescriptors(matchers))) {
  if (!PLACED.has(name) && typeof value === "function" && (writable || configurable)) watch(matchers, name);
}
watch(chai.assert, "fail");
watch(expect, "unreachable");
for (const name of ["waitFor", "waitUntil"]) {
  const ask = vi[name];
  if (state.wrapped.has(ask)) continue;
  vi[name] = (check, options) => ask(() => state.retrying.run(true, check), options);
  state.wrapped.add(vi[name]);
}

/** Where in the project the assertion stands. */
function placeOf(error) {
  const line = String(error?.stack).split("\n").find((frame) => /^\s+at /.test(frame) && !/node_modules|test-swallowed\.mjs|node:/.test(frame));
  return line ? ` (${line.trim()})` : "";
}

function report(where) {
  const found = state.failures.splice(0);
  if (found.length === 0) return;
  const [first] = found;
  throw new Error(`${found.length} assertion${found.length === 1 ? "" : "s"} failed ${where} and nothing reported it: a fake the code under test catches, or a promise nobody awaits. Collect what the fake saw and check it in the test. First: ${String(first?.message).slice(0, 400)}${placeOf(first)}`, { cause: first });
}

afterEach(({ task }) => {
  if (task.result?.state === "fail" || task.fails) state.failures.length = 0;
  else report("during this test");
});
// Outside every test: a `beforeAll`, or work that outlived the last one.
afterAll(() => report("outside a test"));

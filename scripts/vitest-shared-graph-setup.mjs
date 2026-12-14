// Setup for the test files that share one module graph per worker (the `app-shared` project in
// vitest.config.ts). Vitest itself restores spies between files; this undoes the rest of what a file
// can leave behind for the next file in the same worker: stubbed globals and env, fake timers (and a
// `vi.setSystemTime` clock, which `useRealTimers` also uninstalls), and direct writes to `process.env`.
// Module-level memos stay on purpose: the database harness's migrated images and compiled chains
// (packages/database/src/testing) are keyed by their inputs, and reusing them is the point of sharing.
// A file that needs a fresh one (it points the harness at another cache before it loads) is isolated.
import { afterAll, beforeAll, vi } from "vitest";

let env;
beforeAll(() => {
  env = { ...process.env };
});
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
  for (const [key, value] of Object.entries(env)) if (process.env[key] !== value) process.env[key] = value;
});

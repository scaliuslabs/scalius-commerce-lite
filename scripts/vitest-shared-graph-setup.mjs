// Setup for the test files that share one module graph per worker (the `app-shared` project in
// vitest.config.ts). Vitest itself restores spies between files; this undoes the rest of what a file
// can leave behind for the next file in the same worker: stubbed globals and env, fake timers, and
// direct writes to `process.env`.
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

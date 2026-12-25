// A page's language for a test that renders or formats without a layout read.
import { requestRuntime, type StorefrontRuntime } from "./api/runtime";

/**
 * Runs `task` on a page in `language`, on the server and in a browser test alike.
 * `runtime` is the module's copy a Vite server loaded, when the code under test is
 * there. A layout read that fails meanwhile (a render test has no API) changes nothing.
 */
export function onPageIn<T>(language: string, task: () => T, runtime: Pick<typeof requestRuntime, "run"> = requestRuntime): T {
  const page = Object.defineProperties({} as StorefrontRuntime, {
    STORE_LANGUAGE: { get: () => language, set: () => undefined },
    STORE_REGION: { get: () => "BD", set: () => undefined },
  });
  if (typeof document === "undefined") return runtime.run(page, task);
  const before = document.documentElement.lang;
  document.documentElement.lang = language;
  try {
    return task();
  } finally {
    document.documentElement.lang = before;
  }
}

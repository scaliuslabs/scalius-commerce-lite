// eslint-disable-next-line no-restricted-syntax -- the one place that may: it is what the rule names
import { lazy as reactLazy, type ComponentType, type LazyExoticComponent } from "react";

const kit = () => import("./lazy-stand-in").catch(() => null);
// With the page's first files, so it is in memory when a part is missing: no line then would bring it.
void kit();

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- as React's own `lazy` types it
type Any = ComponentType<any>;
/** A window says when it is open and hears that it was closed, by these two names: missing, it can say so and be opened again. */
type Speaks<T> = T extends ComponentType<infer Props>
  ? ("open" extends keyof Props ? ("onOpenChange" extends keyof Props ? unknown : { needs: "onOpenChange beside open" })
    : "onOpenChange" extends keyof Props ? { needs: "open beside onOpenChange" } : unknown)
  : unknown;
type Load<T> = () => Promise<{ default: T & Speaks<T> }>;

/**
 * React's `lazy`, for a part whose file may not come (a bad line, a new
 * version meanwhile). React keeps that failure for ever and throws it at the
 * page; here the part's place says so and asks again. Only a file that did not
 * come: a fault of the part itself goes to the page's boundary as before.
 */
export const lazy = <T extends Any>(load: Load<T>): LazyExoticComponent<T> => orStandIn<T>(load, false);

/** `lazy` for what nobody waits for (who else is here, a check in the background): missing, it draws nothing. */
export const lazyQuiet = <T extends Any>(load: Load<T>): LazyExoticComponent<T> => orStandIn<T>(load, true);

const orStandIn = <T extends Any>(load: () => Promise<{ default: T }>, quiet: boolean) => reactLazy<T>(() => load().catch(async (error: unknown) => {
  const ready = await kit();
  if (ready) return { default: ready.standIn(load, error, quiet) as unknown as T };
  // Not even the stand-in came, so no file does: the page's boundary says so, and of a quiet part nobody.
  if (!quiet) throw error;
  return { default: (() => null) as unknown as T };
}));

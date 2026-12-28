import { AsyncLocalStorage } from "node:async_hooks";
import { runWithFixedSettings } from "@scalius/core/settings-store";
import { resolveDatabaseConfiguration, type DatabaseEnvironment } from "@scalius/database/provider";
import { limitsOf, readLimitsFrom, type LimitsOfStore, type StoreDatabase } from "@scalius/shared/capacity";

/** The limits the running work was opened with. It keeps them while it waits, whatever `env` the next request brings. */
const limits = new AsyncLocalStorage<LimitsOfStore>();
readLimitsFrom(() => limits.getStore());
/** Those whose refusals were logged. */
const told = new WeakSet<LimitsOfStore>();

/** The database this store is bound to; a wrong configuration, which every request then reports, has the tightest facts. */
function boundDatabase(env: Env): StoreDatabase {
  try {
    return resolveDatabaseConfiguration(env as unknown as DatabaseEnvironment).provider;
  } catch {
    return "d1";
  }
}

/**
 * Every entrance the host calls (a request, a scheduled run, an app's call) does its work in here, with the `env` it
 * was given: under the store's limits (its database's facts and its own `SCALIUS_LIMITS`), and with the settings its
 * host fixes (`SCALIUS_SETTINGS`) over the saved ones. Both hold for this work, from its first line to its last.
 */
export function openStore<T>(env: Env, work: () => T): T {
  const store = limitsOf({ database: boundDatabase(env), own: env.SCALIUS_LIMITS });
  if (!told.has(store)) {
    told.add(store);
    for (const { name, reason } of store.refused) console.error(`[limits] ${name} ${reason}; the store runs on its normal value`);
  }
  return limits.run(store, () => runWithFixedSettings(env.SCALIUS_SETTINGS, work));
}

import { runWithFixedSettings } from "@scalius/core/settings-store";
import { resolveDatabaseConfiguration, type DatabaseEnvironment } from "@scalius/database/provider";
import { startLimits, type StoreDatabase } from "@scalius/shared/capacity";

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
 * host fixes (`SCALIUS_SETTINGS`) over the saved ones.
 */
export function openStore<T>(env: Env, work: () => T): T {
  for (const { name, reason } of startLimits({ database: boundDatabase(env), own: env.SCALIUS_LIMITS })) {
    console.error(`[limits] ${name} ${reason}; the store runs on its normal value`);
  }
  return runWithFixedSettings(env.SCALIUS_SETTINGS, work);
}

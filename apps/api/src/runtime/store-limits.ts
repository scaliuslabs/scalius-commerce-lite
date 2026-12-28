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

/** The limits of the store this `env` is of. Every entrance the host calls begins with it: a request, a scheduled run, an app's call. */
export function startStoreLimits(env: Env): void {
  for (const { name, reason } of startLimits({ database: boundDatabase(env), own: env.SCALIUS_LIMITS })) {
    console.error(`[limits] ${name} ${reason}; the store runs on its normal value`);
  }
}

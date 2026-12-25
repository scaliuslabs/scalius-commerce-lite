// An app FX provider as the markets' `FxRateSource` (MARKETS-DESIGN D5;
// packages/plugin-sdk/docs/apps.md, "Providers", fx): the dashboard asks it once when
// the merchant chooses it, and the scheduled tick asks it for every market
// that uses it (`refreshMarketFxRates`). Pages and checkouts read the stored
// rate only.

import { resolveAppProvider, type AppProviders } from "@scalius/core/integrations/provider-port";
import { getPluginInstallation } from "@scalius/core/modules/plugins";
import { sendOldRateNotice } from "@scalius/core/modules/notifications";
import { listOldAppRates, refreshMarketFxRates, type MarketFxRefreshResult, type OldAppRate } from "@scalius/core/modules/markets";
import type { Database } from "@scalius/database/client";
import type { FxRateSource } from "@scalius/shared/market-pricing";
import { getCredentialEncryptionKey } from "../../utils/encryption-key";
import { backgroundAppProviders } from "./app-providers";

/** The app's rates as a rate source, or the merchant-facing reason it cannot answer. */
export async function appFxRateSource(apps: AppProviders, id: string): Promise<(FxRateSource & { label: string }) | { issue: string }> {
  const choice = await resolveAppProvider(apps, "fx", id);
  if (!choice.provider) return { issue: choice.issue };
  const provider = choice.provider;
  return {
    id,
    label: provider.label,
    async rate(from, to) {
      const answer = await provider.rates({ base: from, quotes: [to] }, {});
      const quote = answer.rates.find((entry) => entry.currency === to);
      return quote ? { rate: quote.rate, asOf: quote.asOf ? new Date(quote.asOf) : null } : null;
    },
  };
}

/** The scheduled refresh of every market whose rate an app sets (one call per market currency). */
export async function refreshAppFxRates(db: Database, env: Env, ctx: ExecutionContext): Promise<MarketFxRefreshResult> {
  let apps: AppProviders | null = null;
  return refreshMarketFxRates(db, async (id) => {
    apps ??= backgroundAppProviders(env, db, ctx, getCredentialEncryptionKey(env as unknown as Record<string, unknown>));
    const source = await appFxRateSource(apps, id);
    return "issue" in source ? null : source;
  });
}

/** Old rates with their app's name, read only while there is one. */
export async function nameOldRates(db: Database, rates: readonly OldAppRate[]) {
  return Promise.all(rates.map(async ({ marketId, market, appId, asOf, stopped }) => ({
    marketId, market, appId, stopped,
    app: (await getPluginInstallation(db, appId))?.manifest.name ?? appId,
    asOf: asOf === null ? null : new Date(asOf * 1_000).toISOString(),
  })));
}

/** After a refresh that failed: a push for each market whose last rate is half a day old or more. */
export async function tellStaffOfOldRates(db: Database, env: Env): Promise<void> {
  for (const rate of await nameOldRates(db, await listOldAppRates(db))) {
    await sendOldRateNotice(db, env, rate).catch((error: unknown) => {
      console.warn("[scheduled] The old rate notice was not sent:", error instanceof Error ? error.name : "error");
    });
  }
}

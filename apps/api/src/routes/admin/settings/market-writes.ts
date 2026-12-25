// The market edit both Settings → Markets (`dashboard.markets.update`) and
// the stable app API (`markets.update`) run: the request's own rules around
// core `updateMarket`. An exchange rate app chosen as the source is asked for
// its rate now; a market's own currency must be one an active payment method
// charges; the backup market's language is the store's default language, so
// changing it needs settings.general.edit; a change of the backup market's
// price increment rebuilds the catalogue projections (card prices round to it).
import type { Context } from "hono";
import { getMarket, updateMarket, type MarketRecord, type MarketUpdate } from "@scalius/core/modules/markets";
import { marketPriceListWrites } from "@scalius/core/modules/price-lists";
import { getActivePaymentMethods } from "@scalius/core/modules/payments";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { normalizeSupportedCurrencyCode } from "@scalius/shared/currency";
import { isMarketFxRateFresh } from "@scalius/shared/presentment";
import { isFxRate } from "@scalius/shared/money-chain";
import { MANUAL_FX_RATE_SOURCE_ID, type ListPriceChoice } from "@scalius/shared/market-pricing";
import { AppError, ValidationError } from "../../../utils/api-error";
import { appFxRateSource } from "../../../plugins/providers/fx";
import { assertAppProviderInstalled, requestAppProviders } from "../../../plugins/providers/app-providers";
import { getCredentialEncryptionKey } from "../../../utils/encryption-key";
import { requestPaymentProviders } from "../../../plugins/providers/payment";
import { rebuildCatalogProjectionsAfterWrite } from "../../../background/catalog";

type AppContext = Context<{ Bindings: Env }>;

/** A market edit in the service's units (minor units, basis points); the rate's as-of time is the platform's to set. */
export type MarketEdit = Omit<MarketUpdate, "fxRateAsOf"> & {
  /** With a new currency: what the market's price lists charge in it. */
  listPrices?: ListPriceChoice;
};

export interface MarketEditOptions {
  /**
   * Refuse a typed `fxRate` while an exchange rate app sets the market's rate
   * (the app API: a field it sends is saved or refused). Without it the rate
   * is ignored, as the dashboard's form sends it always.
   */
  refuseIgnoredRate?: boolean;
}

export async function saveMarketEdit(c: AppContext, id: string, edit: MarketEdit, options: MarketEditOptions = {}): Promise<MarketRecord> {
  const db = c.get("db");
  const current = await getMarket(db, id);
  assertMayChangeStoreLanguage(c, current, edit.presence);
  const currencyCode = edit.currencyCode !== undefined
    ? normalizeSupportedCurrencyCode(edit.currencyCode) ?? current.shopCurrencyCode
    : current.currencyCode;
  // An app sets the rate: it is asked now (the save fails without an answer), and a typed rate is not used.
  const appSource = edit.fxRateSource !== undefined && edit.fxRateSource !== MANUAL_FX_RATE_SOURCE_ID;
  const nextSource = edit.fxRateSource ?? current.fxRateSource;
  if (options.refuseIgnoredRate && edit.fxRate !== undefined && nextSource !== MANUAL_FX_RATE_SOURCE_ID) {
    throw new ValidationError("An exchange rate app sets this market's rate. Send fxRateSource `manual` with the rate to set it by hand.");
  }
  const quote = appSource ? await appFxRateNow(c, edit.fxRateSource!, current.shopCurrencyCode, currencyCode) : null;
  const { fxRate: typedRate, listPrices, ...rest } = edit;
  const fxRate = quote?.rate ?? (nextSource === MANUAL_FX_RATE_SOURCE_ID ? typedRate : undefined);
  // A market's own currency must be one an active payment method charges.
  const chargeable = edit.currencyCode ? await chargeableCurrencies(c) : "any" as const;
  const { market, priceIncrementChanged } = await updateMarket(db, id, {
    ...rest,
    ...(fxRate === undefined ? {} : { fxRate }),
    ...(quote ? { fxRateAsOf: quote.asOf } : {}),
  }, { chargeable }, (change) => marketPriceListWrites(db, change, listPrices));
  if (priceIncrementChanged) {
    // Card prices in the catalogue projections round to the increment.
    await rebuildCatalogProjectionsAfterWrite(c, db, "markets");
  }
  return market;
}

/**
 * The backup market's root language is the store's default language
 * (Settings → Languages): changing it is a language setting, which
 * settings.general.edit governs, not the markets permission alone.
 */
function assertMayChangeStoreLanguage(c: AppContext, current: MarketRecord, presence: MarketEdit["presence"]): void {
  if (!current.isBackup || !presence) return;
  if (presence.locale.trim().toLowerCase() === current.presence?.locale) return;
  const permissions = (c.get("adminPermissions") as ReadonlySet<string> | undefined) ?? new Set<string>();
  if (permissions.has(PERMISSIONS.SETTINGS_GENERAL_EDIT)) return;
  throw new AppError(403, "forbidden", "The backup market's language is the store's default language. Change it in Settings → Languages.", {
    reason: "store_default_language",
    permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
  });
}

/** The exchange rate app's rate for the market currency now, or the merchant-facing reason it has none. */
export async function appFxRateNow(c: AppContext, sourceId: string, shopCurrencyCode: string, currencyCode: string): Promise<{ rate: string; asOf: number }> {
  await assertAppProviderInstalled(c.get("db"), "fx", sourceId);
  const source = await appFxRateSource(requestAppProviders(c), sourceId);
  if ("issue" in source) throw new ValidationError(source.issue);
  if (currencyCode === shopCurrencyCode) throw new ValidationError(`This market sells in ${shopCurrencyCode}, the shop currency, so it needs no exchange rate.`);
  const answer = await source.rate(shopCurrencyCode, currencyCode).catch(() => null);
  if (!answer) throw new ValidationError(`${source.label} gave no ${currencyCode} rate. Check the app's settings, or keep manual rates.`);
  const asOf = Math.floor((answer.asOf?.getTime() ?? Date.now()) / 1_000);
  if (!isFxRate(answer.rate) || !isMarketFxRateFresh({ fxSource: sourceId, fxAsOf: asOf })) {
    throw new ValidationError(`${source.label} gave no recent valid ${currencyCode} rate. Check the app's settings, or keep manual rates.`);
  }
  return { rate: answer.rate, asOf };
}

/**
 * The currencies the store's active payment methods can charge: "any" when
 * one charges every currency (Stripe), else their declared currencies. Cash
 * on delivery collects any currency in its cash increment, but only for its
 * countries, so it counts only for the shop currency.
 */
export async function chargeableCurrencies(c: AppContext): Promise<readonly string[] | "any"> {
  const providers = await requestPaymentProviders(c as never);
  const active = await getActivePaymentMethods(c.get("db"), getCredentialEncryptionKey(c.env as unknown as Record<string, unknown>), providers);
  const codes = new Set<string>();
  for (const methodId of active.enabledMethods) {
    const gateway = providers.get(methodId);
    if (!gateway) continue;
    if (gateway.chargeCurrencies === "any") return "any";
    for (const code of gateway.chargeCurrencies) codes.add(code);
  }
  return [...codes];
}

// Installed apps' providers of one port. Apart from the settings screens'
// queries: order lists and reports name an app's payment method, and must not
// download every settings read for it.
import { getApiV1AdminSettingsProviders } from "@scalius/api-client/sdk";
import { apiData, type ApiResult } from "../api";
import { queryKeys } from "../query-keys";

/**
 * The installed apps' providers of one port, with the readiness its callers
 * check: every courier, SMS gateway and fraud checker is an app's; offered
 * beside the built-in email senders and tax rates (payments: payment-providers.ts).
 */
export type AppProviderKind =
  | "courier" | "sms" | "email" | "courier_history" | "tax" | "translation" | "ai"
  | "messaging" | "push" | "search" | "address" | "fx" | "identity" | "payout";
export type AppProvider = ApiResult<typeof getApiV1AdminSettingsProviders>["providers"][number];
type AppProvidersAnswer = ApiResult<typeof getApiV1AdminSettingsProviders>;
/** One read of a port, two views of it: the providers it lists, and the services still switched off. */
export const appPortQuery = (kind: AppProviderKind | "payment") => ({
  queryKey: queryKeys.settings.appProviders(kind),
  queryFn: () => apiData(getApiV1AdminSettingsProviders({ query: { kind } })),
});
const listedProviders = (answer: AppProvidersAnswer): AppProvider[] => answer.providers;
export const appProvidersQuery = (kind: AppProviderKind) => ({ ...appPortQuery(kind), select: listedProviders });
/** A service of an installed app whose feature is off. */
export type SwitchedOffService = AppProvidersAnswer["switchedOff"][number];
const switchedOff = (answer: AppProvidersAnswer): SwitchedOffService[] => answer.switchedOff ?? [];
export const switchedOffServicesQuery = (kind: AppProviderKind | "payment") => ({ ...appPortQuery(kind), select: switchedOff });

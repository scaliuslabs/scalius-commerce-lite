import { useQuery } from "@tanstack/react-query";
import { isQualifiedProviderId } from "@scalius/shared/plugins/providers/kinds";
import { useProviderPortAccess } from "~/lib/provider-port-access";
import { appPortQuery } from "~/lib/api-query-options/app-providers";
import { appPaymentMethodNames, appPaymentProvidersQuery } from "~/lib/api-query-options/payment-providers";

/** Installed apps change rarely; an order page needn't re-read them on every visit. */
const APP_NAMES_STALE_MS = 5 * 60 * 1000;

/** Whether any of these stored methods is an app's (`<plugin id>:<provider id>`). */
export function hasAppPaymentMethod(methods: readonly (string | null | undefined)[]): boolean {
  return methods.some((method) => isQualifiedProviderId(method));
}

/**
 * The names of installed apps' payment providers, by method id, for labelling
 * orders, payments and refunds (`paymentMethodLabel`). Read only when `needed`
 * (a screen shows an app method) and the staff member may read payment
 * settings; otherwise app methods read as their provider id in words.
 */
export function useAppPaymentMethodNames(needed: boolean): ReadonlyMap<string, string> | undefined {
  const canRead = useProviderPortAccess("payment").canView;
  return useQuery({
    ...appPaymentProvidersQuery,
    enabled: needed && canRead,
    staleTime: APP_NAMES_STALE_MS,
    select: (answer) => appPaymentMethodNames(answer.providers),
  }).data;
}

/**
 * The app behind an order's method, when the staff member may read them, and
 * whether it works now (its app runs and its feature is on): `undefined`
 * while unknown, `null` when no installed app has it.
 */
export function useOrderPaymentApp(method: string | null | undefined, needed: boolean): { appName: string; working: boolean } | null | undefined {
  const canRead = useProviderPortAccess("payment").canView;
  const id = method ?? "";
  const { data } = useQuery({
    ...appPortQuery("payment"),
    enabled: needed && canRead && isQualifiedProviderId(id),
    staleTime: APP_NAMES_STALE_MS,
  });
  if (!needed || !canRead || !isQualifiedProviderId(id) || !data) return undefined;
  const provider = data.providers.find((entry) => entry.id === id);
  if (provider) return { appName: provider.appName, working: provider.readiness?.enabled !== false };
  const off = data.switchedOff.find((entry) => entry.id === id);
  return off ? { appName: off.appName, working: false } : null;
}

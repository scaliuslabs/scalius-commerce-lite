// Installed apps' payment providers (`GET /admin/settings/providers?kind=payment`),
// inactive and unconfigured ones too, with their readiness. The payments
// settings list them beside the built-in gateways; order screens read their
// names, since orders store an app method as `<plugin id>:<provider id>`.
import { queryOptions } from "@tanstack/react-query";
import type { AppPaymentProvider } from "~/components/admin/settings/payment-method-rows";
import { appPortQuery } from "./settings-screens";

export const appPaymentProvidersQuery = queryOptions({
  ...appPortQuery("payment"),
  select: (answer): AppPaymentProvider[] => answer.providers,
});

/** Provider names by method id, for labelling orders. */
export function appPaymentMethodNames(providers: readonly Pick<AppPaymentProvider, "id" | "name">[]): ReadonlyMap<string, string> {
  return new Map(providers.map((provider) => [provider.id, provider.name]));
}

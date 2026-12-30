import type { PluginInstallation } from "../plugins";

/** The buyer-facing services active apps provide, as the layout tells the storefront. */
export interface PluginStorefrontServices {
  /** The address autocomplete app at checkout, with the countries it knows. */
  address: { id: string; countries: "any" | string[] } | null;
  /** Sign-in apps the sign-in page offers ("Continue with …"), in app id order. */
  signIn: Array<{ id: string; name: string }>;
}

/**
 * Which buyer services active apps approved for those ports provide, from
 * active installations already read (no read of its own). The first app by
 * id answers address; every sign-in app is offered. Readiness (settings) is
 * checked where the service is used: address then gives no suggestions,
 * sign-in returns to the sign-in page. The store's search is no page's
 * business: the API asks the search app itself (catalog search-app.ts).
 */
export function activePluginStorefrontServices(installations: Iterable<PluginInstallation>): PluginStorefrontServices {
  const services: PluginStorefrontServices = { address: null, signIn: [] };
  const sorted = [...installations].sort((left, right) => left.pluginId.localeCompare(right.pluginId));
  for (const installation of sorted) {
    const approved = installation.grant?.providers ?? [];
    for (const provider of installation.manifest.providers) {
      if (!approved.includes(provider.kind)) continue;
      const id = `${installation.pluginId}:${provider.id}`;
      if (provider.kind === "address") services.address ??= { id, countries: provider.countries === "any" ? "any" : [...provider.countries] };
      else if (provider.kind === "identity" && services.signIn.length < 6) services.signIn.push({ id, name: provider.name });
    }
  }
  return services;
}

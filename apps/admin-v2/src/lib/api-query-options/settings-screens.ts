// Queries the settings screens read. Route loaders import them from here, not
// from the screen components, so the screens (and their catalogs and deps)
// stay out of the always-loaded entry chunk.
import {
  getApiV1AdminAnalytics,
  getApiV1AdminSettingsAllowedCountries,
  getApiV1AdminSettingsAuth,
  getApiV1AdminSettingsBusiness,
  getApiV1AdminSettingsCheckoutFlow,
  getApiV1AdminSettingsCheckoutLanguages,
  getApiV1AdminSettingsCheckoutReadiness,
  getApiV1AdminSettingsCurrency,
  getApiV1AdminSettingsCustomerRequests,
  getApiV1AdminSettingsDeliveryLocations,
  getApiV1AdminSettingsEmail,
  getApiV1AdminSettingsConversationTopics,
  getApiV1AdminSettingsMarketingConsent,
  getApiV1AdminSettingsMedia,
  getApiV1AdminSettingsMetaConversions,
  getApiV1AdminSettingsNotificationChannels,
  getApiV1AdminSettingsPaymentMethods,
  getApiV1AdminSettingsPlatform,
  getApiV1AdminSettingsProviders,
  getApiV1AdminSettingsSecurity,
  getApiV1AdminSettingsSecurityRuntimeSources,
  getApiV1AdminSettingsSecurityImageHosts,
  getApiV1AdminSettingsSms,
  getApiV1AdminSettingsStripe,
} from "@scalius/api-client/sdk";
import type {
  MessageLanguage,
  EmailStore,
  NotificationTemplates,
} from "@scalius/core/modules/notifications/browser";
import type { getCountries } from "@scalius/shared/customer-utils";
import { parseMerchantCspSources } from "@scalius/shared/security-csp";
import type { NetTermsSettings } from "@scalius/shared/payment-terms";
import { countClearableAgentConnections, listAgentConnections } from "~/components/admin/agent-access/api";
import type { GatewayStatus } from "~/components/admin/settings/payment-method-outcome";
import type { PolicyKind } from "~/components/admin/settings/policy-templates";
import { apiClient, apiData, type ApiResult } from "../api";
import { queryKeys } from "../query-keys";
import { addressPlaceQuery, deliveryProvidersQueryOptions } from "./delivery";
import { getAdminUsers, getRbacRoles } from "./rbac";

// ── Store ────────────────────────────────────────────────────────────────

type Country = ReturnType<typeof getCountries>[number];
export interface CountryPolicy {
  allowedCountries: Country[];
  allowedCountriesMode: "include" | "exclude";
}

export const businessQuery = {
  queryKey: queryKeys.settings.business(),
  queryFn: () => apiData(getApiV1AdminSettingsBusiness()),
};
export const platformQuery = {
  queryKey: queryKeys.settings.platform(),
  queryFn: () => apiData(getApiV1AdminSettingsPlatform()),
};
export const currencyQuery = {
  queryKey: queryKeys.settings.currency(),
  queryFn: () => apiData(getApiV1AdminSettingsCurrency()),
};
export const countriesQuery = {
  queryKey: queryKeys.settings.allowedCountries(),
  queryFn: async (): Promise<CountryPolicy & { revision: number }> => {
    const data = await apiData(getApiV1AdminSettingsAllowedCountries());
    return {
      allowedCountries: (Array.isArray(data.allowedCountries) ? data.allowedCountries : []) as Country[],
      allowedCountriesMode: data.allowedCountriesMode === "exclude" ? "exclude" : "include",
      revision: data.revision,
    };
  },
};

// ── Payments ─────────────────────────────────────────────────────────────

/**
 * Method ids are `cod`, built-in gateway ids and app providers'
 * `<plugin id>:<provider id>`; `gateways` lists every gateway the store can
 * offer (built in first, then active apps' providers).
 */
export type PaymentMethods = {
  enabledMethods: string[];
  defaultMethod: string;
  revision: number;
  activeMethods?: string[];
  activeDefaultMethod?: string;
  gateways: ApiResult<typeof getApiV1AdminSettingsPaymentMethods>["gateways"];
  gatewayStatus: Partial<Record<string, GatewayStatus>>;
  /** The invoice's net days and who may pay by it (used while `net_terms` is on). */
  netTerms: NetTermsSettings;
};

export const checkoutFlowQuery = {
  queryKey: queryKeys.settings.checkoutFlow(),
  queryFn: () => apiData(getApiV1AdminSettingsCheckoutFlow()),
};
export const paymentMethodsQuery = {
  queryKey: queryKeys.settings.paymentMethods(),
  queryFn: async () => (await apiData(getApiV1AdminSettingsPaymentMethods())) as unknown as PaymentMethods,
};
/** A gateway document as read: keys, flags and its `revision` (kept apart from the form values). */
export type GatewayValues = Record<string, string | boolean | number>;
/** Stripe's keys (other gateways are apps: their keys live in the app's settings). */
export const gatewayQuery = (gateway: "stripe") => ({
  queryKey: queryKeys.settings.paymentGateway(gateway),
  queryFn: async (): Promise<GatewayValues> => await apiData(getApiV1AdminSettingsStripe()),
});

// ── Checkout ─────────────────────────────────────────────────────────────

const LANGUAGES_PARAMS = { page: 1, limit: 10, sort: "name", order: "asc" } as const;
export const languagesQuery = {
  queryKey: queryKeys.settings.checkoutLanguages(LANGUAGES_PARAMS),
  queryFn: () => apiData(getApiV1AdminSettingsCheckoutLanguages({ query: LANGUAGES_PARAMS })),
};
export const checkoutReadinessQuery = {
  queryKey: queryKeys.settings.checkoutReadiness(),
  queryFn: () => apiData(getApiV1AdminSettingsCheckoutReadiness()),
};
export const customerRequestsQuery = {
  queryKey: queryKeys.settings.customerRequests(),
  queryFn: async () => {
    const { policy, revision } = await apiData(getApiV1AdminSettingsCustomerRequests());
    return { ...policy, revision };
  },
};

// ── Shipping ─────────────────────────────────────────────────────────────

/** Bangladesh's cities, thanas and areas: the places its addresses pick from. */
export const areaCountsQuery = {
  queryKey: [...queryKeys.settings.deliveryLocations(), "counts"],
  queryFn: async () => {
    const [cities, zones, areas] = await Promise.all(
      (["city", "zone", "area"] as const).map((type) =>
        apiData(getApiV1AdminSettingsDeliveryLocations({ query: { ...addressPlaceQuery(type), page: 1, limit: 1 } })),
      ),
    );
    return { cities: cities!.pagination.total, zones: zones!.pagination.total, areas: areas!.pagination.total };
  },
};
export const couriersQuery = deliveryProvidersQueryOptions();


// TODO(sdk): the generated SDK predates delivery zones; switch these raw calls
// to it after `pnpm generate:sdk`.
export const ZONES_URL = "/api/v1/admin/settings/shipping-methods";

interface Rate {
  id: string;
  kind: "delivery" | "pickup";
  name: string;
  fee: number;
  freeOver: number | null;
  rateSource: string;
  rateService: string | null;
  fallbackFee: number | null;
  description: string | null;
  pickupAddress: string | null;
  pickupHours: string | null;
  isActive: boolean;
}
interface Place {
  id: string;
  name: string;
  type: "city" | "zone" | "area";
  parentName: string | null;
}
/** One region a zone serves: a whole country, or one admin area or postal prefix of it. */
interface ZoneRegion {
  countryCode: string;
  adminArea: string | null;
  postalPrefix: string | null;
}
interface Zone {
  id: string;
  name: string;
  revision: number;
  regions: ZoneRegion[];
  /** Bangladesh delivery areas. */
  locations: Place[];
  rates: Rate[];
}
export interface DeliveryZones {
  zones: Zone[];
  pickup: { revision: number; rates: Rate[] };
}

export const deliveryZonesQuery = {
  queryKey: queryKeys.settings.shippingMethods(),
  queryFn: () => apiData(apiClient.get<{ 200: { data: DeliveryZones } }>({ url: ZONES_URL })),
};

export { PROFILES_URL, shippingProfilesQuery, type ShippingProfile, type ShippingProfileRate } from "./shipping-profiles";

// ── Policies ─────────────────────────────────────────────────────────────

export type PoliciesPayload = Record<PolicyKind, string | null> & { revision: number };

// Not in the generated SDK yet: the route is new (dashboard.policies.get/update).
export const POLICIES_URL = "/api/v1/admin/settings/policies";
export const policiesQuery = {
  queryKey: ["settings", "policies"] as const,
  queryFn: () => apiData(apiClient.get<{ 200: { success: boolean; data: PoliciesPayload } }>({ url: POLICIES_URL })),
};

// ── Notifications ────────────────────────────────────────────────────────

export const customerRulesQuery = {
  queryKey: queryKeys.settings.notificationChannels(),
  queryFn: () => apiData(getApiV1AdminSettingsNotificationChannels()),
};
export const emailQuery = {
  queryKey: queryKeys.settings.email(),
  queryFn: () => apiData(getApiV1AdminSettingsEmail()),
};
export const smsQuery = {
  queryKey: queryKeys.settings.sms(),
  queryFn: () => apiData(getApiV1AdminSettingsSms()),
};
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
export const authQuery = {
  queryKey: queryKeys.settings.auth(),
  queryFn: () => apiData(getApiV1AdminSettingsAuth()),
};

export interface TemplatesData {
  templates: NotificationTemplates;
  revision: number;
  /** The message copy of the language shown: the defaults' and the email frame's. */
  language: MessageLanguage;
  /** The store language shown; null for the default language. */
  locale: string | null;
  defaultLocale: string;
  /** The store's languages: each has its own version of the templates. */
  locales: Array<{ locale: string; published: boolean }>;
  /** The store as its emails show it; `nameFromAddress` when no business name is set. */
  store: EmailStore & { storefrontUrl: string | null; nameFromAddress: boolean };
}

// Stopgap until `pnpm generate:sdk` adds the notification template operations.
export const TEMPLATES_URL = "/api/v1/admin/settings/notification-channels/templates";

export const templatesQuery = {
  queryKey: [...queryKeys.settings.notificationChannels(), "templates"] as const,
  queryFn: async () => (await apiData(apiClient.get({ url: TEMPLATES_URL }))) as TemplatesData,
};

/** The templates in one of the store's languages (`bn`); undefined: the default language. */
export const templatesInLanguageQuery = (locale: string | undefined): {
  queryKey: readonly string[];
  queryFn: () => Promise<TemplatesData>;
} => locale
  ? {
      queryKey: [...templatesQuery.queryKey, locale],
      queryFn: async () => (await apiData(apiClient.get({ url: TEMPLATES_URL, query: { locale } }))) as TemplatesData,
    }
  : templatesQuery;

// ── Customer accounts ────────────────────────────────────────────────────

export const signInPolicyQuery = {
  queryKey: [...authQuery.queryKey, "policy"],
  queryFn: async () => {
    const auth = await authQuery.queryFn();
    return {
      identity: auth.customerIdentity,
      revision: auth.revision,
    };
  },
};

/** Marketing consent: the checkout checkbox and e-mail double opt-in (`{ settings, revision }`). */
export const marketingConsentQuery = {
  queryKey: queryKeys.settings.marketingConsent(),
  queryFn: () => apiData(getApiV1AdminSettingsMarketingConsent()),
};

export const conversationTopicsQuery = {
  queryKey: queryKeys.settings.conversationTopics(),
  queryFn: () => apiData(getApiV1AdminSettingsConversationTopics()),
};

// ── Apps ─────────────────────────────────────────────────────────────────

const TRACKING_PARAMS = { page: 1, limit: 100, sort: "name", order: "asc", trashed: "false" } as const;
export const trackingQuery = {
  queryKey: queryKeys.analytics.list(TRACKING_PARAMS),
  queryFn: () => apiData(getApiV1AdminAnalytics({ query: TRACKING_PARAMS })),
};

export const metaQuery = {
  queryKey: queryKeys.settings.metaConversions(),
  queryFn: () => apiData(getApiV1AdminSettingsMetaConversions()),
};

const LIST_LIMIT = 100;
const DISCONNECTED_LIMIT = 20;

/**
 * Active connections, connections the platform revoked for a stolen sign-in
 * key (in view until staff dismiss them), the most recently disconnected ones
 * (by staff, by the platform or by the tool itself), and how many old ones
 * "Clear old connections" would remove.
 */
export const aiAccessQuery = {
  queryKey: ["agent-access", "card"] as const,
  queryFn: async () => {
    const [page, attention, disconnected, clearable] = await Promise.all([
      listAgentConnections({ page: 1, limit: LIST_LIMIT, status: "active" }),
      listAgentConnections({ page: 1, limit: LIST_LIMIT, status: "attention" }),
      listAgentConnections({ page: 1, limit: DISCONNECTED_LIMIT, status: "revoked" }),
      countClearableAgentConnections(),
    ]);
    return {
      connections: page.connections,
      revokedForSecurity: attention.connections,
      // Disconnected ones stay in view, most recent first, with who and when, until "Clear old connections".
      disconnected: disconnected.connections,
      total: page.pagination.total,
      clearable: clearable.total,
      // The server's verdict on this session (store owner, two-step verified).
      canManage: page.canManage === true,
    };
  },
};

// ── Staff ────────────────────────────────────────────────────────────────

export const staffQuery = { queryKey: queryKeys.adminUsers.list(), queryFn: getAdminUsers };
export const rolesQuery = { queryKey: queryKeys.rbac.roles(), queryFn: getRbacRoles };

// ── Advanced ─────────────────────────────────────────────────────────────

export const trustedWebsitesQuery = {
  queryKey: queryKeys.settings.security(),
  // Platform origins are always trusted, so only merchant additions show.
  queryFn: async () => {
    const [security, inherited] = await Promise.all([
      apiData(getApiV1AdminSettingsSecurity()),
      apiData(getApiV1AdminSettingsSecurityRuntimeSources()),
    ]);
    const platform = new Set(inherited.map((source) => source.source).filter(Boolean));
    return {
      sources: parseMerchantCspSources(security.cspAllowedDomains).filter((source) => !platform.has(source)),
      images: parseMerchantCspSources(security.imageSources).filter((source) => !platform.has(source)),
      revision: security.revision,
    };
  },
};

/** The other hosts the catalogue's images come from (a private page draws them only when allowed). */
export const catalogueImageHostsQuery = {
  queryKey: queryKeys.settings.securityImageHosts(),
  queryFn: async () => (await apiData(getApiV1AdminSettingsSecurityImageHosts())).hosts,
};

export interface MediaValues {
  canonicalCdnUrl: string;
  aliases: string;
}

export const mediaQuery = {
  queryKey: queryKeys.settings.media(),
  queryFn: async (): Promise<MediaValues & { revision: number }> => {
    const data = (await apiData(getApiV1AdminSettingsMedia())) as {
      canonicalCdnUrl?: string;
      canonicalHostAliases?: string[];
      revision: number;
    };
    return {
      canonicalCdnUrl: data.canonicalCdnUrl ?? "",
      aliases: (data.canonicalHostAliases ?? []).join("\n"),
      revision: data.revision,
    };
  },
};

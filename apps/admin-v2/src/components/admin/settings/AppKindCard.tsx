/**
 * The settings card of an app provider kind that has no built-in choice list:
 * chat apps (Notifications), exchange rates (Markets), address autocomplete
 * (Checkout), sign-in with other accounts (Customer accounts), search
 * (Integrations) and payouts to sellers (Payments). It lists the installed apps' providers of the kind, each with
 * its readiness and its setup sheet, then the services still switched off, or
 * says in one line that there is none. The machine translation and AI drafting
 * cards draw the same list (`AppServices`).
 */
import { useQuery } from "@tanstack/react-query";
import { InlineError } from "~/components/admin/states/InlineError";
import { useMessages } from "~/i18n";
import { appKindsMessages } from "~/i18n/settings-app-kinds";
import { useProviderPortAccess } from "~/lib/provider-port-access";
import { appProvidersQuery, type AppProviderKind } from "~/lib/api-query-options/settings-screens";
import { AppProviderStatus } from "./AppProviderStatus";
import { SettingsCard } from "./SettingsPage";
import { SwitchedOffServices, useSwitchedOffServices } from "./SwitchedOffServices";
import type { SettingsCardId } from "./settings-search";

type KindMessage = keyof (typeof appKindsMessages)["en"];

export const APP_KIND_CARDS = {
  messaging: { id: "chatApps", title: "chatTitle", description: "chatDescription", empty: "chatEmpty" },
  fx: { id: "exchangeRates", title: "ratesTitle", description: "ratesDescription", empty: "ratesEmpty" },
  address: { id: "addressAutocomplete", title: "addressTitle", description: "addressDescription", empty: "addressEmpty" },
  identity: { id: "otherSignIn", title: "signInTitle", description: "signInDescription", empty: "signInEmpty" },
  search: { id: "appSearch", title: "searchTitle", description: "searchDescription", empty: "searchEmpty" },
  payout: { id: "payoutApps", title: "payoutTitle", description: "payoutDescription", empty: "payoutEmpty" },
} as const satisfies Partial<Record<AppProviderKind, { id: SettingsCardId; title: KindMessage; description: KindMessage; empty: KindMessage }>>;

/** The services of a kind: the ones that are on with their setup, the installed apps' switched-off ones, or `empty`. A failed read says so: it is not "no app". */
export function AppServices({ kind, empty }: { kind: AppProviderKind; empty: string }) {
  const t = useMessages(appKindsMessages);
  const { canView } = useProviderPortAccess(kind);
  const providers = useQuery({ ...appProvidersQuery(kind), enabled: canView });
  const switchedOff = useSwitchedOffServices(kind);
  if (!providers.data) return providers.isError ? <InlineError title={t("loadFailed")} error={providers.error} onRetry={() => void providers.refetch()} /> : null;
  return (
    <div className="flex flex-col gap-4">
      {providers.data.map((provider) => <AppProviderStatus key={provider.id} provider={provider} />)}
      {providers.data.length === 0 && switchedOff.length === 0 ? <p className="text-body text-muted-foreground">{empty}</p> : null}
      <SwitchedOffServices kind={kind} />
    </div>
  );
}

export function AppKindCard({ kind }: { kind: keyof typeof APP_KIND_CARDS }) {
  const t = useMessages(appKindsMessages);
  const card = APP_KIND_CARDS[kind];
  const { canView } = useProviderPortAccess(kind);
  // Cards hide themselves for roles that cannot read their providers.
  if (!canView) return null;
  return (
    <SettingsCard id={card.id} title={t(card.title)} description={t(card.description)}>
      <AppServices kind={kind} empty={t(card.empty)} />
    </SettingsCard>
  );
}

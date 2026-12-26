// Home's setup guide, as Shopify's: a card with a progress count, a short list
// of the steps that matter for a new store, and one action per step. Each
// step is checked from the store's own data (GET /admin/dashboard/setup-guide),
// never because it was clicked. Dismissing hides the card for this staff
// member only, with Undo in the toast and "Show setup guide" in Home's menu.
// Code-split: Home's loader fetches it for a staff member who still has the guide.
import { Suspense, useState, type CSSProperties, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { postApiV1AdminDashboardSetupGuideDismiss, postApiV1AdminSettingsStoreSetupSampleCatalogTrash } from "@scalius/api-client/sdk";
import { useCurrency } from "~/hooks/use-currency";
import { useOffersSamples } from "./sample-access";
import { useShowSetupGuide } from "./use-show-setup-guide";
import { Button } from "~/components/ui/button";
import { Card, CardDescription, CardHeader, CardTitle } from "~/components/ui/card";
import { useMediaQuery } from "~/hooks/use-media-query";
import { formatNumber, useLocale, useMessages } from "~/i18n";
import { setupGuideMessages } from "~/i18n/setup-guide";
import { apiData, type ApiResult } from "~/lib/api";
import { queryKeys } from "~/lib/query-keys";
import { toast } from "~/lib/toast";
import type { getApiV1AdminDashboardSetupGuide } from "@scalius/api-client/sdk";
import { useCommand } from "~/lib/use-command";
import { usePermissions } from "~/contexts/PermissionContext";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { lazy } from "~/lib/lazy";
import { formatList } from "@scalius/shared/locale-words";
import { translationFor } from "../apps/app-text";

/**
 * The card is built from what Home's first download already holds (Button,
 * Card, the router) and draws its few glyphs here. A new importer of the icon
 * library or of a Radix package regroups their shared chunks, and the list
 * screens' first download grows with them (apps/admin-v2/vite.config.ts).
 */
function Glyph({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className ?? "size-4"}>
      {children}
    </svg>
  );
}

// Only a store whose Bangladesh zone has no places to choose loads it (its dialog and icons stay off Home's first download).
const BangladeshPlacesNotice = lazy(() =>
  import("../settings/BangladeshPlacesNotice").then((module) => ({ default: module.BangladeshPlacesNotice })));

/** The API counts drafts up to here ("1,000+"). */
const DRAFT_COUNT_CAP = 1000;

export type SetupGuideData = ApiResult<typeof getApiV1AdminDashboardSetupGuide>;

type StepKey = "details" | "product" | "theme" | "payments" | "shipping" | "pack" | "policy" | "domain" | "order";

interface Step {
  key: StepKey;
  done: boolean;
  to: string;
  /** A storefront page the step opens in a new tab instead (the test order). */
  href?: string;
  search?: Record<string, string>;
  /** A line under the step's text: what is still in the way (drafts, counted up to 1,000). */
  draftCount?: number;
  /** Store setup's sample products still in the store (the product step offers removing them). */
  sampleCount?: number;
  /** The step's action, when it is not the step's usual one. */
  action?: "draftsAction" | "orderManualAction";
  params?: Record<string, string>;
  /** The page the step opens, for the role check (a step the person can't open isn't shown). */
  access: string;
  /** Rates serve Bangladesh but buyers there have no City and Thana: the step offers loading them instead. */
  needsPlaces?: boolean;
  /** The apps made for the store's country: the step names them. */
  apps?: SetupGuideData["countryApps"];
  body: "detailsBody" | "productBody" | "themeBody" | "paymentsBody" | "paymentsBodyBd" | "shippingBody" | "packBody" | "policyBody" | "domainBody" | "orderBody" | "orderBodyManual";
}

/** The guide's steps for this store, in the order a new store needs them. */
export function setupGuideSteps(guide: SetupGuideData, canOpen: (to: string) => boolean): Step[] {
  const { steps, countryApps, countryCode, setupNeeded, drafts, testOrderUrl } = guide;
  // Only drafts so far: the step says so and opens them (the one draft, or the Draft view) to make them active.
  const draftsOnly = !steps.product && drafts.count > 0;
  const productStep: Step = draftsOnly
    ? {
      key: "product", done: false, access: "/admin/products", body: "productBody",
      draftCount: drafts.count, action: "draftsAction",
      ...(drafts.count === 1 && drafts.newestId
        ? { to: "/admin/products/$productId/edit", params: { productId: drafts.newestId } }
        : { to: "/admin/products", search: { status: "draft" } }),
    }
    : { key: "product", done: steps.product, to: "/admin/products/new", access: "/admin/products/new", body: "productBody" };
  if (guide.sampleProducts > 0) productStep.sampleCount = guide.sampleProducts;
  // A test order is a buyer's: the storefront with a product in the cart. Until the
  // store has a web address and a live product, the order form is the way to try it.
  const orderStep: Step = testOrderUrl
    ? { key: "order", done: steps.order, to: "/admin/orders", href: testOrderUrl, access: "/admin/orders", body: "orderBody" }
    : { key: "order", done: steps.order, to: "/admin/orders/new", access: "/admin/orders/new", body: "orderBodyManual", action: "orderManualAction" };
  const all: Step[] = [
    { key: "details", done: steps.details, to: setupNeeded ? "/admin/welcome" : "/admin/settings/store", access: "/admin/settings/store", body: "detailsBody" },
    productStep,
    { key: "theme", done: steps.theme, to: "/admin/online-store/theme", access: "/admin/online-store/theme", body: "themeBody" },
    {
      key: "payments", done: steps.payments, to: "/admin/settings/payments", access: "/admin/settings/payments",
      body: countryCode === "BD" ? "paymentsBodyBd" : "paymentsBody",
    },
    { key: "shipping", done: steps.shipping, to: "/admin/settings/shipping", access: "/admin/settings/shipping", body: "shippingBody", needsPlaces: guide.shippingNeedsPlaces },
    // The apps made for the store's country, whoever made them; one opens its own page.
    ...(countryApps.length > 0
      ? [{
        key: "pack" as const, done: countryApps.some((app) => app.status === "active"), access: "/admin/apps", body: "packBody" as const, apps: countryApps,
        ...(countryApps.length === 1 && countryApps[0]!.status !== "available"
          ? { to: "/admin/apps/$pluginId", params: { pluginId: countryApps[0]!.id } }
          : { to: "/admin/apps" }),
      }]
      : []),
    { key: "policy", done: steps.policy, to: "/admin/settings/policies", access: "/admin/settings/policies", body: "policyBody" },
    { key: "domain", done: steps.domain, to: "/admin/settings/store", access: "/admin/settings/store", body: "domainBody" },
    orderStep,
  ];
  return all.filter((step) => canOpen(step.access));
}

export default function SetupGuide({ guide, canOpen }: { guide: SetupGuideData; canOpen: (to: string) => boolean }) {
  const t = useMessages(setupGuideMessages);
  const locale = useLocale();
  const appWords = (step: Step, word: "name" | "tagline") =>
    (step.apps ?? []).map((app) => translationFor(app.translations, locale)?.[word] ?? app[word] ?? "").filter(Boolean);
  const queryClient = useQueryClient();
  const steps = setupGuideSteps(guide, canOpen);
  const done = steps.filter((step) => step.done).length;
  const complete = steps.length > 0 && done === steps.length;
  const [expanded, setExpanded] = useState(true);
  // On a phone eight steps fill the first screen: show the step to do next, the rest on request.
  const phone = useMediaQuery("(max-width: 639px)");
  const [showAll, setShowAll] = useState(false);
  const [open, setOpen] = useState(() => steps.find((step) => !step.done)?.key ?? "");

  const { hasPermission } = usePermissions();
  // Leaving store setup by a link or a reload skipped its offer of samples: it waits here until there is a product.
  const { code: currencyCode } = useCurrency();
  const offersSamples = useOffersSamples()(currencyCode) && guide.sampleProducts === 0 && guide.drafts.count === 0 && !guide.steps.product && canOpen("/admin/welcome");
  const canRemoveSamples = hasPermission(ADMIN_PERMISSIONS.PRODUCTS_BULK_OPERATIONS);
  const removeSamples = useCommand({
    // One slice per call, each settling every sample it reads; the server says how many remain.
    mutationFn: async () => {
      let kept = 0;
      for (let calls = 0; calls < 50; calls += 1) {
        const result = await apiData(postApiV1AdminSettingsStoreSetupSampleCatalogTrash());
        kept += result.kept;
        if (result.remaining === 0) return { kept };
      }
      throw new Error("Sample products are still left after 50 calls.");
    },
    onSuccess: async ({ kept }) => {
      // Samples the merchant edited are theirs now: say they stayed.
      if (kept > 0) toast(t("samplesRemoved"), { description: t("samplesKept", { count: kept }) });
      else toast(t("samplesRemoved"));
      await queryClient.invalidateQueries({ queryKey: queryKeys.dashboard.setupGuide() });
    },
    onError: () => toast.error(t("samplesRemoveFailed")),
  });

  const show = useShowSetupGuide();
  const dismiss = useCommand({
    mutationFn: () => apiData(postApiV1AdminDashboardSetupGuideDismiss()),
    onSuccess: () => {
      queryClient.setQueryData<SetupGuideData>(queryKeys.dashboard.setupGuide(), (current) => current && { ...current, dismissed: true });
      toast(t("dismissed"), { duration: 10_000, action: { label: t("undo"), onClick: () => show.mutate() } });
    },
    onError: () => toast.error(t("dismissFailed")),
  });

  if (steps.length === 0) return null;
  const nextIndex = Math.max(0, steps.findIndex((step) => !step.done));
  const collapsed = phone && !showAll && steps.length > 1;
  const shown = collapsed ? [steps[nextIndex]!] : steps;
  return (
    <Card>
      <CardHeader className="gap-3 pb-3">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 flex-col gap-1">
            <CardTitle>{complete ? t("allDoneTitle") : t("title")}</CardTitle>
            <CardDescription>{complete ? t("allDoneBody") : t("description")}</CardDescription>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button variant="ghost" size="sm" loading={dismiss.isPending} onClick={() => dismiss.mutate()}>
              {t("dismiss")}
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={expanded ? t("collapse") : t("expand")}
              aria-expanded={expanded}
              onClick={() => setExpanded((current) => !current)}
            >
              <Glyph>{expanded ? <path d="m18 15-6-6-6 6" /> : <path d="m6 9 6 6 6-6" />}</Glyph>
            </Button>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <span className="text-body tabular-nums text-muted-foreground">
            {t("progress", { done: formatNumber(done), total: formatNumber(steps.length) })}
          </span>
          <div
            role="progressbar"
            aria-label={t("title")}
            aria-valuemin={0}
            aria-valuemax={steps.length}
            aria-valuenow={done}
            className="h-1.5 flex-1 overflow-hidden rounded-full bg-secondary"
          >
            <div className="h-full w-(--progress) rounded-full bg-primary" style={{ "--progress": `${(done / steps.length) * 100}%` } as CSSProperties} />
          </div>
        </div>
      </CardHeader>
      {expanded ? (
        <ul className="border-t px-4">
          {shown.map((step) => {
            const isOpen = open === step.key;
            return (
              <li key={step.key} className="border-b last:border-b-0">
                <button
                  type="button"
                  aria-expanded={isOpen}
                  aria-controls={`setup-step-${step.key}`}
                  onClick={() => setOpen(isOpen ? "" : step.key)}
                  className="flex min-h-11 w-full items-center gap-3 rounded-lg py-3 text-start text-body font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="flex h-lh shrink-0 items-center">
                    {step.done ? (
                      <Glyph className="size-4 rounded-full bg-success p-0.5 text-success-foreground"><path d="M20 6 9 17l-5-5" /></Glyph>
                    ) : (
                      <Glyph className="size-4 text-muted-foreground"><circle cx="12" cy="12" r="10" strokeDasharray="3 3" /></Glyph>
                    )}
                  </span>
                  <span className="sr-only">{step.done ? t("stepDone") : t("stepTodo")}:</span>
                  <span className="flex-1">{step.key === "pack" ? t("pack", { apps: formatList(appWords(step, "name"), locale) }) : t(step.key)}</span>
                  <Glyph className="size-4 shrink-0 text-muted-foreground">{isOpen ? <path d="m18 15-6-6-6 6" /> : <path d="m6 9 6 6 6-6" />}</Glyph>
                </button>
                {isOpen ? (
                  <div id={`setup-step-${step.key}`} className="flex flex-col items-start gap-3 pb-4 ps-7">
                    <div className="flex flex-col gap-1">
                      <p className="text-body text-muted-foreground">{(step.apps?.length === 1 && appWords(step, "tagline")[0]) || t(step.body)}</p>
                      {step.draftCount ? (
                        <p className="text-body font-medium">
                          {step.draftCount >= DRAFT_COUNT_CAP
                            ? t("draftsNoteMany", { count: `${formatNumber(DRAFT_COUNT_CAP)}+` })
                            : t("draftsNote", { count: step.draftCount })}
                        </p>
                      ) : null}
                    </div>
                    {step.sampleCount ? (
                      <div className="flex flex-col items-start gap-2">
                        <p className="text-body font-medium">
                          {t("samplesNote", { count: Math.min(step.sampleCount, DRAFT_COUNT_CAP) })}
                        </p>
                        {canRemoveSamples ? (
                          <Button type="button" variant="outline" size="sm" loading={removeSamples.isPending} onClick={() => removeSamples.mutate()}>
                            {t("samplesRemove")}
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                    {step.needsPlaces ? (
                      <Suspense fallback={null}>
                        <BangladeshPlacesNotice />
                      </Suspense>
                    ) : null}
                    <Button variant={step.done || step.needsPlaces ? "outline" : "default"} size="sm" asChild>
                      {step.href ? (
                        <a href={step.href} target="_blank" rel="noopener">{t(step.action ?? `${step.key}Action`)}</a>
                      ) : (
                        <Link to={step.to} params={step.params as never} search={step.search as never}>{t(step.action ?? `${step.key}Action`)}</Link>
                      )}
                    </Button>
                    {step.key === "product" && offersSamples ? (
                      <Button variant="outline" size="sm" asChild>
                        <Link to="/admin/welcome" search={{ samples: true }}>{t("samplesAdd")}</Link>
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
          {phone && steps.length > 1 ? (
            <li className="py-2">
              <Button type="button" variant="ghost" size="sm" aria-expanded={!collapsed} onClick={() => setShowAll((current) => !current)}>
                {collapsed ? t("showAllSteps", { count: steps.length }) : t("showFewerSteps")}
              </Button>
            </li>
          ) : null}
        </ul>
      ) : null}
    </Card>
  );
}

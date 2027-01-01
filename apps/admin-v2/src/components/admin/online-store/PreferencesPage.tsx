import { trimTrailingCharacter } from "@scalius/shared/text-scan";
import { Fragment, useState } from "react";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Copy } from "lucide-react";
import { toast } from "~/lib/toast";
import { postApiV1AdminSettingsCatalog, postApiV1AdminSettingsSeo, postApiV1AdminSettingsSeoFeedFilesRegistered } from "@scalius/api-client/sdk";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";
import { SearchableSelect } from "~/components/ui/searchable-select";
import type { StorefrontDefaultListingSort } from "@scalius/shared/listing-sorts";
import { ChoiceField } from "~/components/ui/field";
import { standaloneLinkTarget } from "~/components/ui/link";
import { Textarea } from "~/components/ui/textarea";
import { SaveBarProvider, useSaveBar } from "~/components/admin/shared/SaveBar";
import {
  SEARCH_DESCRIPTION_LENGTH,
  SEARCH_TITLE_LENGTH,
  SearchListingPreview,
} from "~/components/admin/search-listing/SearchListingCard";
import { useStorefrontUrl } from "~/hooks/use-storefront-url";
import { useStoreIdentity } from "~/components/admin/layout/store-identity";
import { apiData } from "~/lib/api";
import { getServerFnError } from "~/lib/api-helpers";
import { queryKeys } from "~/lib/query-keys";
import {
  FEED_SAMPLE_MAX,
  countFeedGaps,
  feedDiagnosticsQueryOptions,
  type FeedDiagnostics,
  type FeedFiles,
} from "~/lib/api-query-options/online-store";
import { catalogSettingsQueryOptions, seoSettingsQueryOptions } from "~/lib/api-query-options/settings";
import { feedFilePath } from "@scalius/shared/catalog-feed-files";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { formatDateTime, useMessages } from "~/i18n";
import { onlineStoreMessages } from "~/i18n/online-store";
import { STOREFRONT_RECORD_PICTURES } from "@scalius/shared/storefront-theme/record-pictures";
import { ImageField } from "./ImageField";
import { Field, OnlineStorePage, SectionCard } from "./shared";
import { useRecordDraft } from "~/hooks/use-record-draft";
import { hasChanges } from "~/lib/form-values";
import { useCommand } from "~/lib/use-command";
import { copyText } from "~/lib/copy-text";

interface Preferences {
  homepageTitle: string;
  homepageMetaDescription: string;
  socialImage: string;
  productCatalogEnabled: boolean;
  includeUnavailableProducts: boolean;
}

function FeedLink({ id, label, url, help }: { id: string; label: string; url: string; help?: string }) {
  const t = useMessages(onlineStoreMessages);
  return (
    <Field id={id} label={label} help={help}>
      <div className="flex gap-2">
        <Input id={id} value={url} readOnly />
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="shrink-0"
          aria-label={t("copyLinkFor", { name: label })}
          onClick={() => {
            copyText(url).then(
              () => toast.success(t("linkCopied")),
              () => toast.error(t("copyFailed")),
            );
          }}
        >
          <Copy />
        </Button>
      </div>
    </Field>
  );
}

/**
 * The example products under a reason. One product alone on its line is a
 * touch target like a button (DESIGN C6); several run together as a sentence
 * ("A, B and 3 more"), where each link stays inline.
 */
export function FeedSampleLine({ samples, products }: { samples: ReadonlyArray<{ id: string; name: string }>; products: number }) {
  const t = useMessages(onlineStoreMessages);
  const alone = samples.length === 1 && products === 1;
  return (
    <p className="text-muted-foreground">
      {samples.map((sample, index) => (
        <Fragment key={sample.id}>
          {index ? ", " : null}
          <Link
            to="/admin/products/$productId/edit"
            params={{ productId: sample.id }}
            className={alone ? `${standaloneLinkTarget} text-link hover:underline` : "text-link hover:underline"}
          >
            {sample.name}
          </Link>
        </Fragment>
      ))}
      {products > samples.length ? ` ${t("andMore", { count: products - samples.length })}` : null}
    </p>
  );
}

/** The feed URL of one file: the first is the bare URL, a later one names where it starts. */
function feedFileUrl(origin: string, path: string, from: string): string {
  return `${origin}${feedFilePath(path, from)}`;
}

/** When a file's products begin: the second of its start. */
function startDate(from: string): Date {
  return new Date(Number(from.split(".")[0]) * 1000);
}

/**
 * The feed links to register. Google and Meta fetch one file per link and one
 * file lists `perFile` products, so a larger catalogue lists every file's link
 * for both feeds and says so. The platform adds files on its own; a file whose
 * links nobody has confirmed adding is marked new, with a control to confirm
 * it, and a file still waiting to be split is named.
 */
export function FeedFileLinks({ origin, files, onRegister, registering = false }: {
  origin: string;
  files: FeedFiles | undefined;
  onRegister?: (starts: string[]) => void;
  registering?: boolean;
}) {
  const t = useMessages(onlineStoreMessages);
  const channels = [
    { key: "facebook", label: t("facebookFeed"), path: "/api/facebook-feed.xml" },
    { key: "google", label: t("googleFeed"), path: "/api/product-feed.xml" },
  ] as const;
  const list = files?.files ?? [];
  const unregistered = list.filter((file) => !file.registered);
  const overfull = list.filter((file) => file.overfull);
  return (
    <>
      {list.length > 1 ? (
        <Alert variant={unregistered.length > 0 ? "warning" : "info"}>
          <AlertTitle>{t("feedFilesTitle", { count: list.length })}</AlertTitle>
          <AlertDescription>
            <p>{t("feedFilesHelp", { perFile: files!.perFile })}</p>
            {unregistered.length > 0 ? <p>{t("feedFilesNew", { count: unregistered.length })}</p> : null}
          </AlertDescription>
        </Alert>
      ) : null}
      {files?.checking ? <p className="text-body text-muted-foreground">{t("feedFilesChecking")}</p> : null}
      {overfull.length > 0 ? (
        <Alert variant="warning">
          <AlertTitle>{t("feedFileOverfullTitle")}</AlertTitle>
          <AlertDescription>{t("feedFileOverfull", { files: overfull.map((file) => file.number).join(", "), perFile: files!.perFile })}</AlertDescription>
        </Alert>
      ) : null}
      {list.length <= 1
        ? channels.map(({ key, label, path }) => (
          <FeedLink key={key} id={`preferences-${key}-feed`} label={label} url={`${origin}${path}`} />
        ))
        : list.map((file) => (
          <div key={file.from} className="space-y-3">
            {channels.map(({ key, label, path }) => (
              <FeedLink
                key={key}
                id={`preferences-${key}-feed-${file.number}`}
                label={t(file.registered ? "feedFileLabel" : "feedFileLabelNew", { name: label, number: file.number })}
                url={feedFileUrl(origin, path, file.from)}
                help={file.from === "0"
                  ? t("feedFileFirst")
                  : t("feedFileFrom", { date: formatDateTime(startDate(file.from), { dateStyle: "medium" }) })}
              />
            ))}
            {!file.registered && onRegister ? (
              <Button type="button" variant="outline" disabled={registering} onClick={() => onRegister([file.from])}>
                {t("feedFileRegistered", { number: file.number })}
              </Button>
            ) : null}
          </div>
        ))}
    </>
  );
}

function FeedLinks({ origin }: { origin: string }) {
  const t = useMessages(onlineStoreMessages);
  const queryClient = useQueryClient();
  const options = feedDiagnosticsQueryOptions(1, true);
  const { data } = useQuery(options);
  const register = useCommand({
    mutationFn: (starts: string[]) => apiData(postApiV1AdminSettingsSeoFeedFilesRegistered({ body: { starts } })),
    onSuccess: () => {
      // The list and the home to-do both count the links nobody confirmed.
      void queryClient.invalidateQueries({ queryKey: [...queryKeys.settings.seo(), "feed-diagnostics"] });
    },
    onError: (error) => toast.error(getServerFnError(error, t("feedFileRegisterFailed"))),
  });
  return (
    <FeedFileLinks
      origin={origin}
      files={data?.files}
      onRegister={(starts) => register.mutate(starts)}
      registering={register.isPending}
    />
  );
}

type FeedReason = FeedDiagnostics["reasons"][number]["reason"];
/** Products that are off the storefront too: leaving them out of the feed is expected. */
const EXPECTED_REASONS = new Set<FeedReason>(["feed_disabled", "inactive_deleted_unpublished"]);

/**
 * One line with the number of products missing from the feed (counted like
 * Home: fixable reasons only), then every reason with its example products,
 * including the ones left out on purpose. Products in the feed whose photo is
 * too small have a line of their own. "Show all" lists up to 50 per reason.
 */
export function FeedIssues() {
  const t = useMessages(onlineStoreMessages);
  const [showAll, setShowAll] = useState(false);
  const preview = useQuery(feedDiagnosticsQueryOptions());
  const full = useQuery({ ...feedDiagnosticsQueryOptions(FEED_SAMPLE_MAX), enabled: showAll });
  const data = (showAll && full.data) || preview.data;
  if (!data) return null;
  const found = data.reasons.filter(({ reason, products }) => products > 0 && !EXPECTED_REASONS.has(reason));
  const small = found.find(({ reason }) => reason === "image_too_small");
  const reasons = found.filter((entry) => entry !== small);
  const showAllButton = (hidden: boolean) => hidden && !showAll ? (
    <Button type="button" variant="link" className="mt-1" onClick={() => setShowAll(true)}>
      {t("showAllProducts")}
    </Button>
  ) : null;
  const { count, atLeast } = countFeedGaps(data);
  const leftOut = reasons.reduce((total, { products }) => total + products, 0) - count;
  return (
    <>
      {small ? (
        <details className="text-body">
          <summary className="cursor-pointer">
            {t(data.scan.truncated ? "feedSmallImagesAtLeast" : "feedSmallImages", { count: small.products })}
          </summary>
          <p className="mt-2 ps-4">{t("feedSmallImagesHelp")}</p>
          <div className="ps-4"><FeedSampleLine samples={small.samples} products={small.products} /></div>
          {showAllButton(small.products > small.samples.length)}
        </details>
      ) : null}
      {reasons.length ? (
        <details className="text-body">
          <summary className="cursor-pointer">
            {/* Past the scan's limit every count is a floor (countFeedGaps). */}
            {count > 0
              ? t(atLeast ? "feedMissingAtLeast" : count === 1 ? "feedMissingOne" : "feedMissing", { count })
              : t(atLeast ? "feedLeftOutAtLeast" : leftOut === 1 ? "feedLeftOutOne" : "feedLeftOut", { count: leftOut })}
          </summary>
          <ul className="mt-2 space-y-2 ps-4">
            {reasons.map(({ reason, products, samples }) => (
              <li key={reason}>
                <p>
                  {t(`feedReason_${reason as Exclude<FeedReason, "feed_disabled" | "inactive_deleted_unpublished" | "image_too_small">}`)}
                  <span className="text-muted-foreground"> · {t(products === 1 ? "oneProduct" : "productCount", { count: products })}</span>
                </p>
                <FeedSampleLine samples={samples} products={products} />
              </li>
            ))}
          </ul>
          {showAllButton(reasons.some(({ products, samples }) => products > samples.length))}
          {data.scan.truncated ? (
            <p className="mt-2 text-muted-foreground">{t("feedScanLimit", { count: data.scan.limit })}</p>
          ) : null}
        </details>
      ) : null}
    </>
  );
}

function PreferencesCards() {
  const t = useMessages(onlineStoreMessages);
  const queryClient = useQueryClient();
  const { data } = useSuspenseQuery(seoSettingsQueryOptions());
  const { storefrontUrl } = useStorefrontUrl();
  const { name: storeName } = useStoreIdentity();
  const origin = trimTrailingCharacter((storefrontUrl ?? ""), "/");
  const { draft, setDraft, entry } = useRecordDraft(data, {
    toDraft: (from): Preferences => ({
      homepageTitle: from!.homepageTitle,
      homepageMetaDescription: from!.homepageMetaDescription,
      socialImage: from!.socialImage,
      productCatalogEnabled: from!.discovery.feeds.productCatalogEnabled,
      includeUnavailableProducts: from!.discovery.feeds.includeUnavailableProducts,
    }),
    revisionOf: (from) => from.revision,
    latest: () => queryClient.fetchQuery({ ...seoSettingsQueryOptions(), staleTime: 0 }),
    send: async (_draft, from, changed) => {
      const feeds = changed(({ productCatalogEnabled, includeUnavailableProducts }) => ({ productCatalogEnabled, includeUnavailableProducts }));
      await apiData(postApiV1AdminSettingsSeo({
        body: {
          ...changed(({ homepageTitle, homepageMetaDescription, socialImage }) => ({ homepageTitle, homepageMetaDescription, socialImage })),
          ...(hasChanges(feeds) ? { discovery: { feeds } } : {}),
          expectedRevision: from!.revision,
        },
      }));
      await queryClient.invalidateQueries({ queryKey: seoSettingsQueryOptions().queryKey });
    },
    fields: (path) => ({
      homepageTitle: "preferences-title",
      homepageMetaDescription: "preferences-description",
      productCatalogEnabled: "preferences-product-feed",
      includeUnavailableProducts: "preferences-sold-out",
    } as Record<string, string>)[path],
  });
  useSaveBar({ ...entry, label: t("preferencesTitle") });
  // Without a title of its own the homepage is listed under the store's name, as the storefront titles it.
  const shownTitle = draft.homepageTitle.trim() || storeName;
  const set = (updates: Partial<Preferences>) => setDraft((current) => ({ ...current, ...updates }));

  return (
    <>
      <SectionCard title={t("homepageListing")} description={t("homepageListingHelp")}>
        {shownTitle ? (
          <SearchListingPreview
            url={origin || "/"}
            title={shownTitle}
            description={draft.homepageMetaDescription}
          />
        ) : null}
        <Field
          id="preferences-title"
          label={t("homepageTitle")}
          help={t("charactersUsed", { count: draft.homepageTitle.length, limit: SEARCH_TITLE_LENGTH })}
        >
          <Input
            id="preferences-title"
            value={draft.homepageTitle}
            maxLength={200}
            aria-describedby="preferences-title-note"
            onChange={(event) => set({ homepageTitle: event.target.value })}
          />
        </Field>
        <Field
          id="preferences-description"
          label={t("homepageDescription")}
          help={t("charactersUsed", { count: draft.homepageMetaDescription.length, limit: SEARCH_DESCRIPTION_LENGTH })}
        >
          <Textarea
            id="preferences-description"
            value={draft.homepageMetaDescription}
            maxLength={1000}
            rows={3}
            aria-describedby="preferences-description-note"
            onChange={(event) => set({ homepageMetaDescription: event.target.value })}
          />
        </Field>
      </SectionCard>

      <SectionCard title={t("socialImage")} description={t("socialImageHelp")}>
        <ImageField
          label={t("socialImageLabel")}
          src={draft.socialImage}
          wide
          size={STOREFRONT_RECORD_PICTURES.share}
          onChange={(image) => set({ socialImage: image.src })}
        />
      </SectionCard>

      {/* Both choices are saved with the page's save bar: checkboxes (DESIGN F9). */}
      <SectionCard title={t("productFeed")} description={t("productFeedHelp")}>
        <ChoiceField
          id="preferences-product-feed"
          label={t("productFeedOn")}
          control={
            <Checkbox
              id="preferences-product-feed"
              checked={draft.productCatalogEnabled}
              onCheckedChange={(checked) => set({ productCatalogEnabled: checked === true })}
            />
          }
        />
        {draft.productCatalogEnabled ? (
          <>
            <ChoiceField
              id="preferences-sold-out"
              label={t("includeSoldOut")}
              control={
                <Checkbox
                  id="preferences-sold-out"
                  checked={draft.includeUnavailableProducts}
                  onCheckedChange={(checked) => set({ includeUnavailableProducts: checked === true })}
                />
              }
            />
            {origin ? (
              <div className="space-y-3">
                <FeedIssues />
                <FeedLinks origin={origin} />
              </div>
            ) : (
              <p className="text-body text-muted-foreground">{t("feedNeedsStoreAddress")}</p>
            )}
          </>
        ) : null}
      </SectionCard>
    </>
  );
}

/** The orders a store may open its listings in (`STOREFRONT_DEFAULT_LISTING_SORTS`), with their dashboard words. */
const LISTING_SORT_LABELS = {
  newest: "sortNewest",
  popular: "sortPopular",
} as const satisfies Record<StorefrontDefaultListingSort, string>;
const LISTING_SORTS = Object.keys(LISTING_SORT_LABELS) as StorefrontDefaultListingSort[];

/** The order listings open in: the catalogue document, saved with the page's save bar. */
function ListingOrderCard() {
  const t = useMessages(onlineStoreMessages);
  const queryClient = useQueryClient();
  const { data } = useSuspenseQuery(catalogSettingsQueryOptions());
  const { draft, setDraft, entry } = useRecordDraft(data, {
    toDraft: (from) => ({ defaultListingSort: from!.defaultListingSort }),
    revisionOf: (from) => from.revision,
    latest: () => queryClient.fetchQuery({ ...catalogSettingsQueryOptions(), staleTime: 0 }),
    send: async (next, from) => {
      await apiData(postApiV1AdminSettingsCatalog({ body: { ...next, expectedRevision: from!.revision } }));
      await queryClient.invalidateQueries({ queryKey: catalogSettingsQueryOptions().queryKey });
    },
    fields: () => "preferences-listing-sort",
  });
  useSaveBar({ ...entry, label: t("productListings") });
  return (
    <SectionCard title={t("productListings")} description={t("productListingsHelp")}>
      <Field short id="preferences-listing-sort" label={t("defaultListingSort")} help={t("defaultListingSortHelp")}>
        <SearchableSelect
          id="preferences-listing-sort"
          value={draft.defaultListingSort}
          options={LISTING_SORTS.map((sort) => ({ value: sort, label: t(LISTING_SORT_LABELS[sort]) }))}
          triggerClassName="w-full"
          onValueChange={(sort) => setDraft({ defaultListingSort: sort as StorefrontDefaultListingSort })}
        />
      </Field>
    </SectionCard>
  );
}

export function PreferencesPage() {
  const t = useMessages(onlineStoreMessages);
  return (
    <SaveBarProvider savedMessage={t("preferencesSaved")}>
      <OnlineStorePage title={t("preferencesTitle")}>
        <PreferencesCards />
        <ListingOrderCard />
      </OnlineStorePage>
    </SaveBarProvider>
  );
}

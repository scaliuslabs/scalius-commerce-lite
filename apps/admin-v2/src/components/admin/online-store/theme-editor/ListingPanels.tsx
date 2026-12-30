/**
 * Collection, category, brand and search pages, as the editor's blocks: how
 * the goods stand and where the filters do. Both are the theme's
 * `blocks.listing`, so one change shows on every listing page; everything
 * else about a list follows from its goods.
 */
import {
  STOREFRONT_FILTER_MIN_RESULTS,
  STOREFRONT_LISTING_FILTERS,
  STOREFRONT_LISTING_VARIANTS,
  storefrontBlockSwitch,
  type StorefrontListingFilters,
} from "@scalius/shared/storefront-theme";
import { Switch } from "~/components/ui/switch";
import { useMessages } from "~/i18n";
import { onlineStoreMessages } from "~/i18n/online-store";
import type { SetTheme, Theme } from "../theme-fields";
import { Sketch, VisualChoice } from "../ThemeChoices";
import { ChoiceField } from "~/components/ui/field";

type Listing = Theme["blocks"]["listing"];
type ListingLayout = keyof typeof STOREFRONT_LISTING_VARIANTS;

const paletteOf = (theme: Theme) => {
  const { colors } = theme.tokens;
  return { paper: colors.background, ink: colors.foreground, line: colors["muted-foreground"], soft: colors.muted, edge: colors.border, accent: colors.primary };
};

const PICTURE = "min-h-0 flex-1 bg-(--sk-soft)";
const row = (key: number) => (
  <span key={key} className="flex min-h-0 flex-1 gap-1 border-b border-(--sk-edge) pb-0.5 last:border-0">
    <span className="aspect-square h-full shrink-0 bg-(--sk-soft)" />
    <span className="flex min-w-0 flex-1 flex-col justify-center gap-0.5"><span className="h-0.5 w-4/5 bg-(--sk-line)" /><span className="h-0.5 w-1/3 bg-(--sk-ink)" /></span>
  </span>
);
const picture = (key: number) => <span key={key} className="flex min-h-0 flex-col gap-0.5"><span className={PICTURE} /><span className="h-0.5 w-3/4 bg-(--sk-ink)" /></span>;

function ListingLayoutSketch({ layout, theme }: { layout: ListingLayout; theme: Theme }) {
  return (
    <Sketch palette={paletteOf(theme)} className="h-16">
      <span data-listing-layout-sketch={layout} className="flex min-h-0 flex-1 gap-1.5">
        {layout === "overview" ? (
          <span className="flex min-h-0 flex-1 flex-col gap-1">
            {[0, 1].map((shelf) => (
              <span key={shelf} className="flex min-h-0 flex-1 flex-col gap-0.5">
                <span className="h-0.5 w-1/3 bg-(--sk-ink)" />
                <span className="grid min-h-0 flex-1 grid-cols-4 gap-1">{[0, 1, 2, 3].map((card) => <span key={card} className="bg-(--sk-soft)" />)}</span>
              </span>
            ))}
          </span>
        ) : null}
        {/* Left to the goods: one half as pictures, one as rows. */}
        {layout === "pictures" || layout === "auto" ? <span className={`grid min-h-0 flex-1 gap-1 ${layout === "auto" ? "grid-cols-2" : "grid-cols-4"}`}>{(layout === "auto" ? [0, 1] : [0, 1, 2, 3]).map(picture)}</span> : null}
        {layout === "rows" || layout === "auto" ? <span className="flex min-h-0 flex-1 flex-col gap-1">{[0, 1, 2].map(row)}</span> : null}
      </span>
    </Sketch>
  );
}

function ListingFilterSketch({ filters, theme }: { filters: StorefrontListingFilters; theme: Theme }) {
  return (
    <Sketch palette={paletteOf(theme)} className="h-16">
      <span data-listing-filter-sketch={filters} className="flex min-h-0 flex-1 flex-col gap-1">
        {filters === "above" ? <span className="flex h-2 gap-1">{[0, 1, 2].map((item) => <span key={item} className="w-1/5 rounded-full border border-(--sk-line)" />)}</span> : null}
        <span className="flex min-h-0 flex-1 gap-1.5">
          {filters === "left" ? <span className="flex w-1/4 flex-col gap-1">{[0, 1, 2, 3].map((item) => <span key={item} className="h-1 rounded-full bg-(--sk-line)" />)}</span> : null}
          <span className="grid min-w-0 flex-1 grid-cols-3 gap-1">{[0, 1, 2].map((item) => <span key={item} className="bg-(--sk-soft)" />)}</span>
        </span>
      </span>
    </Sketch>
  );
}

/** A switch with its label after it and its help underneath (F2), the switch on the first line. */
export function SwitchField({ id, label, help, checked, onCheckedChange }: {
  id: string;
  label: string;
  help?: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <ChoiceField
      id={id}
      label={label}
      help={help}
      control={<Switch id={id} checked={checked} aria-describedby={help ? `${id}-help` : undefined} onCheckedChange={onCheckedChange} />}
    />
  );
}

const setListing = (setDraft: SetTheme, update: (listing: Listing) => Listing) =>
  setDraft((current) => ({ ...current, blocks: { ...current.blocks, listing: update(current.blocks.listing) } }));

/** Where a computer shows the filters; on a phone they open as a sheet, and which come first follows the goods. */
export function ListingFilterSettings({ theme, setDraft }: { theme: Theme; setDraft: SetTheme }) {
  const t = useMessages(onlineStoreMessages);
  return (
    <div className="space-y-4" data-listing-filter-style>
      <VisualChoice
        label={t("listingFilters")}
        value={theme.blocks.listing.filters}
        className="grid-cols-2"
        options={STOREFRONT_LISTING_FILTERS.map((filters) => ({
          value: filters,
          label: t(`listingFilters_${filters}`),
          help: t(`listingFilters_${filters}Help`),
          sketch: <ListingFilterSketch filters={filters} theme={theme} />,
        }))}
        onChange={(filters) => setListing(setDraft, (current) => ({ ...current, filters }))}
      />
      <p className="text-body text-muted-foreground">{t("listingFiltersHelp", { count: STOREFRONT_FILTER_MIN_RESULTS })}</p>
    </div>
  );
}

/** How the goods of a list stand. */
export function ListingGridSettings({ theme, setDraft }: { theme: Theme; setDraft: SetTheme }) {
  const t = useMessages(onlineStoreMessages);
  return (
    <div className="space-y-4" data-listing-default>
      <VisualChoice
        label={t("listingDefault")}
        showLabel
        value={theme.blocks.listing.layout.variant}
        className="grid-cols-2"
        options={(Object.keys(STOREFRONT_LISTING_VARIANTS) as ListingLayout[]).map((layout) => ({
          value: layout,
          label: t(`listing_${layout}`),
          help: t(`listing_${layout}Help`),
          sketch: <ListingLayoutSketch layout={layout} theme={theme} />,
        }))}
        onChange={(layout) => setListing(setDraft, (current) => ({ ...current, layout: storefrontBlockSwitch("listing", current.layout, layout) as Listing["layout"] }))}
      />
    </div>
  );
}

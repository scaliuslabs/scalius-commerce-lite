/**
 * The one section library (research P19): every "+" (between rows, on the
 * canvas edges, the Add section row, the phone's Add) opens it. Search,
 * categories, a thumbnail of each section drawn in the store's own colours,
 * apps' sections with an App badge, and sections that cannot be added here
 * saying why (Webflow's slot restrictions). "Draft with AI" sits at the top.
 * Selection previews one real section; Add alone changes the draft.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowLeft, Info, Play, Search, Sparkles } from "lucide-react";
import {
  STOREFRONT_PRODUCT_FILL_IDS,
  STOREFRONT_PRODUCT_SECTIONS,
  STOREFRONT_SECTION_RENDERERS,
  storefrontFillHasRecords,
  storefrontFillStandsAsRow,
  storefrontProductsKey,
  type StorefrontProductFill,
  type StorefrontSampleRecords,
  type StorefrontSectionType,
  type StorefrontThemeDocument,
} from "@scalius/shared/storefront-theme";
import { cn } from "@scalius/shared/utils";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Field } from "~/components/ui/field";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "~/components/ui/sheet";
import { Input } from "~/components/ui/input";
import { useMediaQuery } from "~/hooks/use-media-query";
import { useMessages } from "~/i18n";
import { onlineStoreMessages } from "~/i18n/online-store";
import { themeEditorFull } from "~/i18n/theme-editor-panes";
import type { ThemeApp } from "~/lib/api-query-options/online-store";
import { Sketch, type SketchPalette } from "../ThemeChoices";
import { SectionLibraryPreview, type LibraryPreviewContext } from "./SectionLibraryPreview";

type MessageKey = keyof (typeof onlineStoreMessages)["en"];
type Category = "all" | "banners" | "products" | "text" | "apps";

const CATEGORY_OF: Record<(typeof STOREFRONT_SECTION_RENDERERS)[number], Exclude<Category, "all" | "apps">> = {
  hero: "banners",
  banner: "banners",
  "banner_mosaic": "banners",
  "shop_by": "banners",
  lookbook: "banners",
  video: "banners",
  "product_rail": "products",
  "product_grid": "products",
  "deal_block": "products",
  "product_tabs": "products",
  collections: "products",
  "endless_grid": "products",
  "recently_viewed": "products",
  "category_tiles": "products",
  "brand_wall": "products",
  editorial: "text",
  faq: "text",
    specifications: "text",
  "seo_text": "text",
  "usp_strip": "text",
  "utility_cards": "text",
  newsletter: "text",
  objects: "text",
};

/** `products`: the "Products" entry with its fill (`storefrontProductsKey`). */
export type LibraryChoice = { type: StorefrontSectionType } | { products: string } | { app: string };

export interface LibraryOption {
  choice: LibraryChoice;
  /** Why it cannot be added here (null: it can). */
  blocked: string | null;
  /** A note that does not stop it (it shows once the store has the data). */
  note?: string;
}

function themePalette(theme: StorefrontThemeDocument): SketchPalette {
  const { colors } = theme.tokens;
  return { paper: colors.background, ink: colors.foreground, line: colors["muted-foreground"], soft: colors.muted, edge: colors.border, accent: colors.primary };
}

const Bar = ({ className }: { className?: string }) => <span className={cn("block h-1 rounded-full bg-(--sk-ink)", className)} />;
const Soft = ({ className }: { className?: string }) => <span className={cn("block rounded-xs bg-(--sk-soft)", className)} />;
const Line = ({ className }: { className?: string }) => <span className={cn("block h-0.5 rounded-full bg-(--sk-line)", className)} />;
const Accent = ({ className }: { className?: string }) => <span className={cn("block h-1.5 w-6 rounded-xs bg-(--sk-accent)", className)} />;
const Cards = ({ count, className }: { count: number; className?: string }) => (
  <span className={cn("grid min-h-0 flex-1 gap-1", className)}>
    {Array.from({ length: count }, (_, index) => <Soft key={index} className="min-h-0" />)}
  </span>
);

/** A small drawing of a section, in the store's colours. */
function SectionSketch({ type }: { type: StorefrontSectionType | "app" }): ReactNode {
  switch (type) {
    case "hero":
      return <span className="flex min-h-0 flex-1 flex-col justify-end gap-1 rounded-xs bg-(--sk-soft) p-1.5"><Bar className="w-1/2" /><Line className="w-1/3" /><Accent /></span>;
    case "banner":
      return <span className="flex min-h-0 flex-1 gap-1.5"><Soft className="flex-1" /><span className="flex flex-1 flex-col justify-center gap-1"><Bar className="w-3/4" /><Line className="w-full" /><Accent /></span></span>;
    case "banner_mosaic":
      return <span className="grid min-h-0 flex-1 grid-cols-3 grid-rows-2 gap-1"><Soft className="col-span-2 row-span-2" /><Soft /><Soft /></span>;
    case "shop_by":
    case "category_tiles":
      return <span className="flex min-h-0 flex-1 flex-col gap-1"><Bar className="w-1/3" /><Cards count={4} className="grid-cols-4" /></span>;
    case "lookbook":
      return <span className="flex min-h-0 flex-1 gap-1"><Soft className="w-2/5" /><Cards count={4} className="grid-cols-2" /></span>;
    case "product_rail":
    case "collections":
    case "recently_viewed":
      return <span className="flex min-h-0 flex-1 flex-col gap-1"><Bar className="w-1/3" /><Cards count={5} className="grid-cols-5" /></span>;
    case "product_grid":
    case "endless_grid":
      return <span className="flex min-h-0 flex-1 flex-col gap-1"><Bar className="w-1/3" /><Cards count={8} className="grid-cols-4" /></span>;
    case "deal_block":
      return <span className="flex min-h-0 flex-1 flex-col gap-1"><span className="flex items-center gap-1"><Bar className="w-1/4" /><Accent className="w-8" /></span><Cards count={4} className="grid-cols-4" /></span>;
    case "product_tabs":
      return <span className="flex min-h-0 flex-1 flex-col gap-1"><span className="flex gap-1"><Accent className="w-5" /><Line className="mt-0.5 w-5" /><Line className="mt-0.5 w-5" /></span><Cards count={4} className="grid-cols-4" /></span>;
    case "brand_wall":
      return <span className="grid min-h-0 flex-1 grid-cols-4 items-center gap-1.5">{[0, 1, 2, 3].map((index) => <Line key={index} className="h-1.5" />)}</span>;
    case "editorial":
    case "seo_text":
      return <span className="flex min-h-0 flex-1 flex-col justify-center gap-1 px-2"><Bar className="w-1/2" /><Line /><Line /><Line className="w-2/3" /></span>;
    case "faq":
    case "specifications":
    case "objects":
      return <span className="flex min-h-0 flex-1 flex-col justify-center gap-1.5 px-1">{[0, 1, 2].map((index) => <span key={index} className="flex items-center justify-between border-b border-(--sk-edge) pb-1"><Line className="w-2/3" /><Line className="w-1.5" /></span>)}</span>;
    case "usp_strip":
      return <span className="grid min-h-0 flex-1 grid-cols-4 items-center gap-1">{[0, 1, 2, 3].map((index) => <span key={index} className="flex items-center gap-0.5"><span className="size-1.5 rounded-full bg-(--sk-accent)" /><Line className="flex-1" /></span>)}</span>;
    case "video":
      return <span className="flex min-h-0 flex-1 items-center justify-center rounded-xs bg-(--sk-soft)"><span className="grid size-4 place-items-center rounded-full bg-(--sk-accent)"><Play className="size-2 fill-(--sk-paper) text-(--sk-paper)" /></span></span>;
    case "utility_cards":
      return <Cards count={4} className="grid-cols-4" />;
    case "newsletter":
      return <span className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1"><Bar className="w-1/3" /><span className="flex w-2/3 gap-1"><span className="h-2 flex-1 rounded-xs border border-(--sk-edge)" /><Accent className="h-2" /></span></span>;
    default:
      return <span className="flex min-h-0 flex-1 items-center justify-center rounded-xs border border-dashed border-(--sk-edge)"><Line className="w-1/3" /></span>;
  }
}

/** What merchants call a section that its name does not say, in both languages. */
const LIBRARY_WORDS: Partial<Record<string, string>> = {
  hero: "slideshow slider carousel slide hero স্লাইডশো স্লাইডার",
  editorial: "testimonials reviews customer quotes about us story রিভিউ মতামত কাস্টমারের কথা আমাদের কথা ক্রেতার",
  products: "new sale offers bestseller popular category collection tabs deal countdown recently viewed grid row নতুন ছাড় অফার বেস্ট সেলার কাউন্টডাউন ট্যাব সম্প্রতি দেখা",
  usp_strip: "trust badges icons features ট্রাস্ট ব্যাজ",
  brand_wall: "logos লোগো",
  newsletter: "email signup subscribe ইমেইল সাবস্ক্রাইব",
  faq: "questions answers প্রশ্ন উত্তর",
};

export function SectionLibrary({ open, onOpenChange, theme, samples, options, apps, preview, aiAvailable, onAdd, onDraftWithAi }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  theme: StorefrontThemeDocument;
  /** What a new section starts with: its preview shows the same. */
  samples: StorefrontSampleRecords;
  options: readonly LibraryOption[];
  apps: readonly ThemeApp[];
  preview: LibraryPreviewContext;
  /** Whether "Draft with AI" leads somewhere (a provider, or the steps to connect one). */
  aiAvailable: boolean;
  onAdd: (choice: LibraryChoice) => void;
  onDraftWithAi: () => void;
}) {
  const t = useMessages(themeEditorFull);
  const store = useMessages(onlineStoreMessages);
  const desktop = useMediaQuery("(min-width: 768px)");
  const [detail, setDetail] = useState(false);
  const back = useRef<HTMLButtonElement>(null);
  const selectedButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (open && !desktop) (detail ? back.current : selectedButton.current)?.focus();
  }, [open, desktop, detail]);
  const [selected, setSelected] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<Category>("all");
  useEffect(() => {
    if (!open) {
      setSelected(null);
      setDetail(false);
      setQuery("");
      setCategory("all");
    }
  }, [open]);
  const appSection = useMemo(() => new Map(apps.flatMap((app) => app.sections.map((section) => [section.key, { app, section }] as const))), [apps]);
  const palette = themePalette(theme);
  // Every section of goods is one entry: what fills it is chosen beside its preview.
  const [fill, setFill] = useState<StorefrontProductFill>("newest");
  const [row, setRow] = useState(false);
  const goods = options.find(({ choice }) => "type" in choice && choice.type === "product_grid");
  const entries = options.filter(({ choice }) => !("type" in choice) || choice.type === "product_grid" || !goods || !STOREFRONT_PRODUCT_SECTIONS.includes(choice.type)).map((option) => {
    if (option === goods) {
      return {
        option,
        key: "products",
        name: store("section_products"),
        description: t("sectionDescription_products"),
        words: LIBRARY_WORDS.products ?? "",
        category: "products" as Category,
        sketch: "product_grid" as StorefrontSectionType | "app",
        app: null as null | { id: string; name: string },
      };
    }
    if ("type" in option.choice) {
      const type = option.choice.type;
      return {
        option,
        key: type,
        name: store(`section_${type}` as MessageKey),
        description: t(`sectionDescription_${type}`),
        words: LIBRARY_WORDS[type] ?? "",
        category: CATEGORY_OF[type as keyof typeof CATEGORY_OF] ?? "text",
        sketch: type as StorefrontSectionType | "app",
        app: null as null | { id: string; name: string },
      };
    }
    const key = (option.choice as { app: string }).app;
    const entry = appSection.get(key);
    return {
      option,
      key,
      name: entry?.section.name ?? key,
      description: entry?.section.description ?? "",
      words: "",
      category: "apps" as Category,
      sketch: "app" as const,
      app: entry ? { id: entry.app.id, name: entry.app.name } : null,
    };
  });
  // Beside the list there is always a section to look at: the merchant's choice, else the first one he can add.
  const [reached, setReached] = useState<string | null>(null);
  const needle = query.trim().toLowerCase();
  const shown = entries.filter((entry) =>
    (category === "all" || entry.category === category)
    && (!needle || `${entry.name} ${entry.description} ${entry.words} ${entry.app?.name ?? ""}`.toLowerCase().includes(needle)));
  const active = entries.find((entry) => entry.key === selected) ?? (desktop ? shown.find((entry) => entry.option.blocked === null) ?? shown[0] : undefined);
  const productsKey = storefrontProductsKey(fill, row);
  /** What the preview draws and Add adds: "Products" with its fill, else the entry itself. */
  const keyOf = (entry: string) => (entry === "products" ? productsKey : entry);
  const choiceOf = (entry: (typeof entries)[number]): LibraryChoice => (entry.key === "products" ? { products: productsKey } : entry.option.choice);
  const categories: Category[] = ["all", "banners", "products", "text", ...(entries.some((entry) => entry.category === "apps") ? ["apps" as const] : [])];
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="left" bar="editor" className="flex flex-col sm:max-w-6xl" data-section-library>
        <SheetHeader>
          <SheetTitle>{t("libraryTitle")}</SheetTitle>
          <SheetDescription className="sr-only">{t("libraryHelp")}</SheetDescription>
        </SheetHeader>
        <div className="flex min-h-0 flex-1 gap-4 p-4">
        <div className={cn("min-h-0 max-w-sm flex-1 flex-col gap-3", active && detail ? "hidden md:flex" : "flex")}>
        <div className="relative">
          <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          {/* eslint-disable-next-line shadcn/no-restyle -- room for the search icon inside the field */}
          <Input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("librarySearch")} aria-label={t("librarySearch")} className="ps-9" />
        </div>
        {aiAvailable ? (
          <button
            type="button"
            onClick={onDraftWithAi}
            className="flex min-h-11 items-center gap-2 rounded-lg bg-info-surface px-3 py-2 text-start text-body text-info hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Sparkles className="size-4 shrink-0" aria-hidden="true" />
            <span><span className="font-medium">{t("draftWithAi")}</span> {t("draftWithAiHint")}</span>
          </button>
        ) : null}
        <div role="group" aria-label={t("libraryCategories")} className="flex flex-wrap gap-1.5">
          {categories.map((value) => (
            <Button key={value} type="button" variant="outline" size="sm" aria-pressed={category === value} onClick={() => setCategory(value)}>
              {t(`libraryCategory_${value}`)}
            </Button>
          ))}
        </div>
        {/* The scroller stands a little wider than its tiles: a chosen one shows its whole ring. */}
        <div className="-m-1 min-h-0 flex-1 overflow-y-auto p-1">
          {shown.length === 0 ? <p className="p-4 text-center text-body text-muted-foreground">{t("libraryEmpty")}</p> : null}
          <ul className="grid grid-cols-2 gap-3" role="radiogroup" aria-label={t("libraryTitle")}>
            {shown.map((entry) => (
              <li key={entry.key}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={active?.key === entry.key}
                  tabIndex={active?.key === entry.key || (!shown.some((item) => item.key === active?.key) && shown[0]?.key === entry.key) ? 0 : -1}
                  aria-describedby={entry.option.blocked ?? entry.option.note ? `library-${entry.key}-note` : undefined}
                  ref={active?.key === entry.key ? selectedButton : undefined}
                  onPointerEnter={() => setReached(entry.key)}
                  onPointerLeave={() => setReached(null)}
                  onClick={() => { setSelected(entry.key); setDetail(true); }}
                  // A merchant who knows it adds it at once.
                  onDoubleClick={() => { if (!entry.option.blocked) onAdd(choiceOf(entry)); }}
                  onKeyDown={(event) => {
                    const delta = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
                    if (!delta) return;
                    event.preventDefault();
                    const next = shown[(shown.indexOf(entry) + delta + shown.length) % shown.length];
                    if (next) {
                      setSelected(next.key);
                      setDetail(true);
                      event.currentTarget.closest('[role="radiogroup"]')?.querySelector<HTMLButtonElement>(`[data-library-item="${CSS.escape(next.key)}"]`)?.focus();
                    }
                  }}
                  data-library-item={entry.key}
                  className={cn("flex w-full flex-col gap-1.5 rounded-xl bg-card p-1.5 text-start shadow-button hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", active?.key === entry.key && "ring-2 ring-ring", entry.option.blocked && "opacity-60")}
                >
                  <Sketch palette={palette}>
                    <SectionSketch type={entry.sketch} />
                  </Sketch>
                  <span className="flex items-center gap-1.5 px-1 text-body font-medium">
                    <span className="min-w-0 truncate" title={entry.name}>{entry.name}</span>
                    {entry.app ? <Badge variant="secondary">{t("appBadge")}</Badge> : null}
                  </span>
                  {/* What stands in its way is said beside its preview; every tile keeps one height. */}
                  {entry.option.blocked ?? entry.option.note ? <span id={`library-${entry.key}-note`} className="sr-only">{entry.option.blocked ?? entry.option.note}</span> : null}
                </button>
                {entry.app ? (
                  <Link to="/admin/apps/$pluginId" params={{ pluginId: entry.app.id }} className="mt-1 inline-block px-2 text-body text-link hover:underline">
                    {t("manageApp", { app: entry.app.name })}
                  </Link>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
        </div>
        <div className={cn("min-h-0 min-w-0 flex-1 flex-col gap-3", active && detail ? "flex" : "hidden md:flex")}>
          {active ? <>
            <div className="flex items-start gap-2">
              <span className="md:hidden"><Button type="button" variant="ghost" size="icon-sm" aria-label={t("libraryBack")} ref={back} onClick={() => setDetail(false)}><ArrowLeft aria-hidden="true" /></Button></span>
              <div className="min-w-0 flex-1">
                <h3 className="text-heading-sm">{active.name}</h3>
                <p className="text-body text-muted-foreground">{active.description}</p>
              </div>
            </div>
            {active.key === "products" ? (
              <div className="flex flex-wrap items-end gap-3">
                <Field id="library-fill" label={t("productsFill")} className="min-w-56 flex-1">
                  <SearchableSelect
                    id="library-fill"
                    value={fill}
                    onValueChange={(next) => setFill(next as StorefrontProductFill)}
                    options={STOREFRONT_PRODUCT_FILL_IDS.map((each) => ({
                      value: each,
                      label: store(`productFill_${each}`),
                      // Nothing to show yet: the store has no category or collection.
                      disabled: !storefrontFillHasRecords(each, samples),
                    }))}
                    triggerClassName="w-full"
                  />
                </Field>
                {storefrontFillStandsAsRow(fill) ? (
                  <div role="group" aria-label={t("productsStand")} className="flex gap-1.5">
                    {([false, true] as const).map((asRow) => (
                      <Button key={String(asRow)} type="button" variant="outline" aria-pressed={row === asRow} onClick={() => setRow(asRow)}>{t(asRow ? "productsAsRow" : "productsAsGrid")}</Button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
            {open && (desktop || detail) ? <SectionLibraryPreview selection={keyOf(active.key)} reached={reached && keyOf(reached)} name={active.name} samples={samples} preview={preview} /> : null}
            {/* Why a section cannot be added is information, not an error. */}
            {active.option.blocked || active.option.note ? <p className="flex gap-1.5 text-body text-muted-foreground">
              {active.option.blocked ? <span className="flex h-lh shrink-0 items-center"><Info aria-hidden="true" className="size-4" /></span> : null}
              <span>{active.option.blocked ?? active.option.note}</span>
            </p> : null}
            <Button type="button" disabled={active.option.blocked !== null} onClick={() => onAdd(choiceOf(active))}>{t("libraryAdd", { name: active.name })}</Button>
          </> : null}
        </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}

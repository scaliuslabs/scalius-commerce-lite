/**
 * Choosing what the editor shows, Shopify's page switcher in the centre of
 * the top bar (research P21): the store's pages, each with the merchant's own
 * layouts under it, the steps of buying and the theme's landing pages (and
 * making a new one), a row each. A page kind with layouts previews one of the
 * store's own; the sidebar says in which layout and which one, and changes
 * either.
 */
import { Suspense, useRef, useState, type ComponentProps } from "react";
import { useQueries } from "@tanstack/react-query";
import {
  Check, ChevronDown, CreditCard, FileText, FolderTree, House, LayoutGrid, LayoutTemplate, Megaphone, Newspaper, Plus, ReceiptText, Search, ShoppingBag, ShoppingCart, UserRound,
  type LucideIcon,
} from "lucide-react";
import {
  STOREFRONT_DEFAULT_LAYOUT,
  STOREFRONT_MAX_LANDING_PAGES,
  STOREFRONT_OWN_LAYOUTS_MAX,
  storefrontLayoutName,
  storefrontLayoutOf,
  storefrontOwnLayoutCount,
} from "@scalius/shared/storefront-theme";
import { cn } from "@scalius/shared/utils";
import { Button } from "~/components/ui/button";
import { useOpenedOnce } from "~/hooks/use-opened-once";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "~/components/ui/command";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { getLocale, useMessages } from "~/i18n";
import { themeEditorMessages } from "~/i18n/theme-editor";
import { firstNavigationResourceQueryOptions, type NavigationContentType, type NavigationResourceOption, type NavigationResourceType } from "~/lib/api-query-options/navigation";
import { lazy } from "~/lib/lazy";
import { NavigationResourcePicker } from "../NavigationResourcePicker";
import type { Theme } from "../theme-fields";
import { RESOURCE_PAGE_KINDS, STORE_PAGE_GROUPS, isResourcePage, pageLayout, pageTemplate, samePage, type EditorPage, type ResourcePageKind } from "./editor-pages";
import { layoutOptions } from "./layout-options";

const loadCreateLandingDialog = () => import("./CreateLandingDialog");
const CreateLandingDialogContent = lazy(() => loadCreateLandingDialog().then((module) => ({ default: module.CreateLandingDialogContent })));

/** Keep the dialog/focus scope and close animation while the form downloads only on first use. */
export function CreateLandingDialog(props: ComponentProps<typeof CreateLandingDialogContent>) {
  const t = useMessages(themeEditorMessages);
  const opened = useOpenedOnce(props.open);
  const open = useRef(props.open);
  open.current = props.open;
  const restorePickerFocus = (event: Event) => {
    // The menu item that opens this dialog unmounts with its popover.
    // Keep focus inside during the lazy handoff; return to the live picker on close.
    event.preventDefault();
    if (!open.current) document.querySelector<HTMLButtonElement>("[data-page-picker]")?.focus();
  };
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      {opened ? <Suspense fallback={
        <DialogContent aria-busy="true" onCloseAutoFocus={restorePickerFocus}>
          <DialogHeader>
            <DialogTitle>{t("newLanding")}</DialogTitle>
            <DialogDescription>{t("newLandingHelp")}</DialogDescription>
          </DialogHeader>
        </DialogContent>
      }><CreateLandingDialogContent {...props} onCloseAutoFocus={restorePickerFocus} /></Suspense> : null}
    </Dialog>
  );
}

export function usePageName() {
  const t = useMessages(themeEditorMessages);
  return (page: EditorPage, theme: Theme): string => {
    if (page.kind === "landing") return theme.pages.landing[page.slug]?.title ?? page.slug;
    const layout = layoutName(theme, page);
    return layout === null ? t(`page_${page.kind}`) : `${t(`page_${page.kind}`)} · ${layout}`;
  };
}

/** The name of the named layout a page shows; null for the theme's default. */
export function layoutName(theme: Theme, page: EditorPage): string | null {
  const id = isResourcePage(page) ? page.layout : undefined;
  const layout = id ? storefrontLayoutOf(theme, pageTemplate(page)!, id) : null;
  return layout && storefrontLayoutName(layout, getLocale());
}

const PAGE_ICONS: Record<EditorPage["kind"], LucideIcon> = {
  home: House, product: ShoppingBag, collection: LayoutGrid, category: FolderTree, search: Search, cart: ShoppingCart,
  page: FileText, post: Newspaper, checkout: CreditCard, receipt: ReceiptText, account: UserRound, landing: Megaphone,
};
/** A pointer crossing the list on its way to a page asks for none of those it passes. */
const REACH_MS = 80;

export function PagePicker({ theme, page, onPage, onReach, onCreate, className }: {
  theme: Theme;
  page: EditorPage;
  onPage: (page: EditorPage) => void;
  /** The pointer or the arrow keys rest on a page: it can be drawn ahead of the choice. */
  onReach: (page: EditorPage) => void;
  /** Absent for staff who may only view the theme. */
  onCreate?: () => void;
  className?: string;
}) {
  const t = useMessages(themeEditorMessages);
  const name = usePageName();
  const [open, setOpen] = useState(false);
  const landing = Object.entries(theme.pages.landing);
  /** A page kind, and under it the merchant's own layouts (a collection's and a category's are the same ones: listed once). */
  const withLayouts = (kind: (typeof STORE_PAGE_GROUPS)[number]["kinds"][number]): EditorPage[] => [
    { kind },
    ...(isResourcePage({ kind }) && kind !== "category"
      ? Object.entries(theme.layouts ?? {}).filter(([, layout]) => layout.kind === pageTemplate({ kind })).map(([id]) => ({ kind: kind as ResourcePageKind, layout: id }))
      : []),
  ];
  const pages: EditorPage[] = [...STORE_PAGE_GROUPS.flatMap(({ kinds }) => kinds.flatMap(withLayouts)), ...landing.map(([slug]) => ({ kind: "landing" as const, slug }))];
  const keyOf = (each: EditorPage) => (each.kind === "landing" ? `landing:${each.slug}` : isResourcePage(each) && each.layout ? `${each.kind}:${each.layout}` : each.kind);
  const [rested, setRested] = useState("");
  const reach = useRef(0);
  const rest = (key: string) => {
    setRested(key);
    window.clearTimeout(reach.current);
    const reached = pages.find((each) => keyOf(each) === key);
    if (reached && !samePage(reached, page)) reach.current = window.setTimeout(() => onReach(reached), REACH_MS);
  };
  const choose = (next: EditorPage) => {
    window.clearTimeout(reach.current);
    onPage(next);
    setOpen(false);
  };
  const row = (value: EditorPage) => {
    const layout = layoutName(theme, value);
    const Icon = layout === null ? PAGE_ICONS[value.kind] : LayoutTemplate;
    const label = layout ?? name(value, theme);
    return (
      // What the page is for finds it too ("policy" finds Pages), without a second line on every row.
      <CommandItem key={keyOf(value)} value={keyOf(value)} keywords={[label, value.kind === "landing" ? `/pages/${value.slug}` : t(`pageHint_${value.kind}`)]} title={label} onSelect={() => choose(value)} className="cursor-pointer">
        {/* A layout stands under its page kind. */}
        <Icon className={cn(layout !== null && "ms-6")} aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {samePage(value, page) ? <Check aria-label={t("pageShown")} /> : null}
      </CommandItem>
    );
  };
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) return window.clearTimeout(reach.current);
        setRested(keyOf(page));
        if (onCreate) void loadCreateLandingDialog().catch(() => undefined);
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          data-page-picker
          aria-label={t("pagePicker", { page: name(page, theme) })}
          title={name(page, theme)}
          className={cn("flex h-11 min-w-0 sm:pointer-fine:h-9 items-center justify-between gap-1.5 rounded-lg bg-topbar-subdued px-2.5 text-body font-medium text-topbar-foreground hover:bg-topbar-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-topbar-progress", className)}
        >
          <span className="min-w-0 truncate">{name(page, theme)}</span>
          <ChevronDown className="size-4 shrink-0 opacity-60" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      {/* The list alone scrolls: the popover is as tall as the screen lets it be, and never cuts a row or what stands under it. */}
      <PopoverContent align="center" className="flex max-h-(--radix-popover-content-available-height) w-72 flex-col overflow-clip p-0">
        <Command value={rested} onValueChange={rest} className="min-h-0">
          <CommandInput aria-label={t("findPage")} placeholder={t("findPage")} />
          <CommandList className="max-h-none min-h-0 flex-1">
            <CommandEmpty>{t("pageNotFound")}</CommandEmpty>
            {STORE_PAGE_GROUPS.map((group) => (
              <CommandGroup key={group.id} heading={t(`pageGroup_${group.id}`)}>{group.kinds.flatMap((kind) => withLayouts(kind).map(row))}</CommandGroup>
            ))}
            {landing.length > 0 ? <CommandGroup heading={t("landingPages")}>{landing.map(([slug]) => row({ kind: "landing", slug }))}</CommandGroup> : null}
          </CommandList>
        </Command>
        {onCreate ? (
          <div className="shrink-0 border-t border-border px-0.5 py-1.5">
            <Button
              type="button"
              variant="ghost"
              className="w-full justify-start"
              disabled={landing.length >= STOREFRONT_MAX_LANDING_PAGES}
              onClick={() => { setOpen(false); onCreate(); }}
            >
              <Plus aria-hidden="true" />
              {t(landing.length >= STOREFRONT_MAX_LANDING_PAGES ? "landingLimit" : "newLanding")}
            </Button>
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

/** How the store lists what a page kind previews: a blog post is a page of another content type. */
function resourceList(kind: ResourcePageKind): { type: NavigationResourceType; contentType?: NavigationContentType } {
  return kind === "post" ? { type: "page", contentType: "article" } : kind === "page" ? { type: "page", contentType: "page" } : { type: kind };
}

/** One of the store's own to preview a page with, or why there is none yet. */
export interface DefaultResource { resource: NavigationResourceOption | null; loading: boolean; failed: boolean }

/**
 * The store's first product (collection, category, page) for each page that
 * previews one, until the merchant picks another. Asked for as soon as the
 * canvas is up, so no page waits for it when it is opened; the first answer
 * stays (a page never changes under the merchant because a list did).
 */
export function useDefaultResources(current: ResourcePageKind | null, ahead: boolean): Record<ResourcePageKind, DefaultResource> {
  const first = useRef<Partial<Record<ResourcePageKind, NavigationResourceOption>>>({});
  const queries = useQueries({
    queries: RESOURCE_PAGE_KINDS.map((kind) => ({ ...firstNavigationResourceQueryOptions(resourceList(kind)), enabled: ahead || kind === current })),
  });
  return Object.fromEntries(RESOURCE_PAGE_KINDS.map((kind, index) => {
    const query = queries[index]!;
    if (query.data) first.current[kind] ??= query.data;
    return [kind, { resource: first.current[kind] ?? null, loading: query.isPending, failed: query.isError }];
  })) as Record<ResourcePageKind, DefaultResource>;
}

/**
 * Above the tree of a page kind that has layouts: which one is edited (and
 * making another), and which of the store's own the canvas shows it with.
 * Search results are a listing with nothing of the store's to choose: their
 * layout is chosen for them here.
 */
export function PageHead({ theme, page, shown, onLayout, onNewLayout, onResource }: {
  theme: Theme;
  page: EditorPage;
  /** What the canvas shows it with; null for search results. */
  shown: DefaultResource | null;
  /** Null: the theme's default. */
  onLayout: (id: string | null) => void;
  /** Absent for staff who may only view the theme. */
  onNewLayout?: () => void;
  onResource: (resource: NavigationResourceOption) => void;
}) {
  const t = useMessages(themeEditorMessages);
  const layout = pageLayout(theme, page);
  if (!layout) return null;
  const full = storefrontOwnLayoutCount(theme) >= STOREFRONT_OWN_LAYOUTS_MAX;
  return (
    <div className="grid shrink-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2 border-b border-border px-4 py-3 text-body" data-page-head={page.kind}>
      <label htmlFor="theme-page-layout" className="text-muted-foreground">{t("layout")}</label>
      <div className="flex min-w-0 items-center gap-1">
        <SearchableSelect
          id="theme-page-layout"
          value={layout.id ?? STOREFRONT_DEFAULT_LAYOUT}
          onValueChange={(id) => onLayout(id === STOREFRONT_DEFAULT_LAYOUT ? null : id)}
          options={layoutOptions(theme, layout.kind, t)}
          disabled={page.kind === "search" && !onNewLayout}
          triggerClassName="min-w-0 flex-1"
        />
        {onNewLayout && page.kind !== "search" ? (
          <Button type="button" variant="ghost" size="icon" aria-label={t("layoutNew")} title={full ? t("layoutLimit", { count: STOREFRONT_OWN_LAYOUTS_MAX }) : t("layoutNew")} disabled={full} onClick={onNewLayout}>
            <Plus aria-hidden="true" />
          </Button>
        ) : null}
      </div>
      {shown && isResourcePage(page) ? (
        <>
          <label htmlFor={`theme-preview-${page.kind}`} className="text-muted-foreground">{t("previewedWith")}</label>
          <NavigationResourcePicker
            id={`theme-preview-${page.kind}`}
            {...resourceList(page.kind)}
            value={shown.resource?.id ?? ""}
            fallbackLabel={shown.resource?.name ?? (shown.loading ? "…" : t(shown.failed ? "resourceFailed" : "previewedNone"))}
            onValueChange={onResource}
          />
        </>
      ) : null}
    </div>
  );
}

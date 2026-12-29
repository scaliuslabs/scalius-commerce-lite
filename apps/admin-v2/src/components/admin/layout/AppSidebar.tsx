import { Suspense, useEffect, useRef, useState } from "react";
import { useLocation, useRouter } from "@tanstack/react-router";
import { ChevronRight, Eye, Menu, PanelLeft, X } from "lucide-react";
import { cn } from "@scalius/shared/utils";
import type { UserMenuUser } from "@/components/auth/UserMenu";
import { InboxNavBadge, useInboxUnread } from "~/components/admin/inbox/InboxNavBadge";
import { ReviewsNavBadge } from "~/components/admin/reviews/ReviewsNavBadge";
import { useMediaQuery } from "~/hooks/use-media-query";
import { useStorefrontUrl } from "~/hooks/use-storefront-url";
import { useMessages } from "~/i18n";
import { shellMessages } from "~/i18n/shell";
import { SETTINGS_ITEM, activeNavChild, isSectionActive, matchesPath, type VisibleNavItem } from "./AdminNav";
import { NAV_ICON_BUTTON, NAV_ROW, NAV_PANEL_QUERY, NAV_RAIL_QUERY } from "./nav-button";
import { ariaKeys } from "./shortcuts";
import { Mark, Wordmark } from "./brand";
import { ShellLink } from "./ShellLink";
import { useShell } from "./shell";
import { lazy } from "~/lib/lazy";

// The settings panel carries its search and avatar; the phone drawer its dialog code.
const SettingsPanel = lazy(() => import("./SettingsPanel").then((module) => ({ default: module.SettingsPanel })));
const SidebarMobileSheet = lazy(() =>
  import("@/components/ui/sidebar-mobile-sheet").then((module) => ({ default: module.SidebarMobileSheet })),
);
// The desktop navigation's flyouts and tooltip (NavFlyouts.tsx): requested when it first draws.
const NavFlyouts = lazy(() => import("./NavFlyouts"));

interface SidebarProps {
  nav: VisibleNavItem[];
  user: UserMenuUser;
  showSettings: boolean;
}

function historyIndex(state: unknown): number {
  const index = (state as { __TSR_index?: unknown } | null)?.__TSR_index;
  return typeof index === "number" ? index : 0;
}

/**
 * Shopify's navigation on the near-black frame. From 976px: a 216px panel
 * (wordmark and collapse button, the sections, Settings) or, collapsed with ⌘B,
 * a 56px icon rail with tooltips; on both, a section with sub-pages opens a
 * flyout of them (NavFlyouts.tsx);
 * Settings swaps the panel for the settings list beside the rail. From 816px
 * only the rail has room: its Menu button opens the panel as a drawer over the
 * page. Narrower (phones, upright tablets) there is the drawer alone, which lists
 * every section with its sub-pages open (no accordions). Between states the
 * canvas' start edge slides (`useColumnSlide`, NavFlyouts.tsx) and a new
 * panel slides in; neither moves on first paint.
 * Search, notifications and the store menu live in the canvas' top bar.
 */
export function AppSidebar({ nav, user, showSettings }: SidebarProps) {
  const t = useMessages(shellMessages);
  const router = useRouter();
  const path = useLocation({ select: (location) => location.pathname });
  const { collapsed, drawerOpen, setDrawerOpen } = useShell();
  const desktop = useMediaQuery(NAV_PANEL_QUERY);
  const railFits = useMediaQuery(NAV_RAIL_QUERY);
  const inSettings = matchesPath(path, SETTINGS_ITEM.to);
  const panelKey = !desktop ? null : inSettings ? "settings" : collapsed ? null : "main";

  // Panels animate in only after the first change, never on page load.
  const firstPanel = useRef(panelKey);
  const [changed, setChanged] = useState(false);
  if (!changed && panelKey !== firstPanel.current) setChanged(true);

  // Where settings were entered from, so Back returns to that page.
  const settingsEntry = useRef<number | null>(null);
  useEffect(() => {
    settingsEntry.current = inSettings ? historyIndex(router.history.location.state) : null;
  }, [inSettings, router]);
  const leaveSettings = () => {
    const entry = settingsEntry.current ?? 0;
    if (entry > 0) router.history.go(entry - 1 - historyIndex(router.history.location.state));
    else void router.navigate({ to: "/admin" });
  };

  const navState = panelKey === "settings" ? "settings" : panelKey ? "panel" : "rail";
  const frame = useRef<HTMLDivElement>(null);
  const closeDrawer = () => setDrawerOpen(false);
  // The panel takes over from 976px: the drawer closes, so narrowing again (or turning a tablet) never reopens it.
  useEffect(() => {
    if (desktop) setDrawerOpen(false);
  }, [desktop, setDrawerOpen]);
  const panel = (drawer: boolean) =>
    inSettings ? (
      <Suspense fallback={null}>
        <SettingsPanel user={user} onBack={leaveSettings} onClose={drawer ? closeDrawer : undefined} />
      </Suspense>
    ) : (
      <MainPanel nav={nav} showSettings={showSettings} onClose={drawer ? closeDrawer : undefined} />
    );

  const drawer = desktop ? null : (
    <Suspense fallback={null}>
      <SidebarMobileSheet open={drawerOpen} onOpenChange={setDrawerOpen} label={inSettings ? t("settings") : t("mainNavigation")}>
        {panel(true)}
      </SidebarMobileSheet>
    </Suspense>
  );
  if (!desktop && !railFits) return drawer;
  return (
    <>
      {drawer}
      <div
        ref={frame}
        data-nav=""
        data-nav-state={navState}
        className={cn("flex h-full shrink-0 overflow-clip print:hidden", navState === "settings" ? "w-68" : navState === "rail" ? "w-14" : "w-54")}
      >
        {navState === "panel" ? null : <Rail nav={nav} showSettings={showSettings} inSettings={inSettings} opensDrawer={!desktop} />}
        {panelKey ? (
          <nav
            key={panelKey}
            aria-label={inSettings ? t("settings") : t("mainNavigation")}
            className={cn("flex h-full w-54 shrink-0 flex-col", changed && "motion-safe:animate-panel-in")}
          >
            {panel(false)}
          </nav>
        ) : null}
        <Suspense fallback={null}>
          <NavFlyouts frame={frame} nav={nav} inSettings={inSettings} state={navState} />
        </Suspense>
      </div>
    </>
  );
}

/**
 * The panel's top row, level with the top bar: the wordmark (home), its letters
 * starting in line with the section icons and lifted 4px (its arrow rises
 * above the letters, so the letters, not the image, sit on the row's centre),
 * and the collapse button, or Close in the phone drawer.
 */
function PanelTop({ onClose }: { onClose?: () => void }) {
  const t = useMessages(shellMessages);
  const { toggleCollapsed } = useShell();
  return (
    <div className="flex h-14 shrink-0 items-center justify-between px-2">
      <ShellLink
        to="/admin"
        current={false}
        aria-label={t("home")}
        onClick={onClose}
        className="flex h-11 items-center rounded-lg px-2 pb-2 outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring md:pointer-fine:h-8"
      >
        <Wordmark />
      </ShellLink>
      {onClose ? (
        <button type="button" onClick={onClose} aria-label={t("closeMenu")} className={NAV_ICON_BUTTON}>
          <X aria-hidden />
        </button>
      ) : (
        <button
          data-tip="keys"
          type="button"
          onClick={toggleCollapsed}
          aria-label={t("collapseNavigation")}
          aria-keyshortcuts={ariaKeys("navigation")}
          className={NAV_ICON_BUTTON}
        >
          <PanelLeft aria-hidden />
        </button>
      )}
    </div>
  );
}

/**
 * The sections and their sub-pages. On a desktop a section shows its
 * sub-pages while one of its pages is open. The phone drawer (`onClose`)
 * shows every sub-page at once, so one tap reaches any page, and opens
 * scrolled to the current one.
 */
function MainPanel({ nav, showSettings, onClose }: { nav: VisibleNavItem[]; showSettings: boolean; onClose?: () => void }) {
  const t = useMessages(shellMessages);
  const path = useLocation({ select: (location) => location.pathname });
  const { storefrontUrl, buildStorefrontPath } = useStorefrontUrl();
  const ungrouped = nav.filter((item) => !item.group);
  const groups = [...new Set(nav.flatMap((item) => (item.group ? [item.group] : [])))];
  const drawer = onClose !== undefined;
  const list = useRef<HTMLDivElement>(null);
  // The drawer opens with the current page in the middle of the list, the pages around it in view.
  useEffect(() => {
    if (drawer) list.current?.querySelector<HTMLElement>("[aria-current=page]")?.scrollIntoView?.({ block: "center" });
  }, [drawer]);

  const renderItem = (item: VisibleNavItem) => {
    const open = isSectionActive(path, item);
    const activeChild = activeNavChild(path, item.children);
    return (
      <li key={item.key} className="group/item relative">
        <ShellLink
          data-flyout={!drawer && !open && item.children.length > 0 ? item.key : undefined}
          to={item.to}
          preload="intent"
          current={open && !activeChild}
          onClick={onClose}
          className={cn(NAV_ROW, activeChild && "font-semibold")}
        >
          <item.icon aria-hidden />
          <span className="truncate">{t(item.key)}</span>
          {item.badge === "inbox" ? <InboxNavBadge /> : null}
        </ShellLink>
        {/* Shopify's eye on the Online store row: the storefront in a new tab (always shown on touch). */}
        {item.key === "onlineStore" && storefrontUrl ? (
          <a
            href={buildStorefrontPath("/") ?? storefrontUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={t("viewStore")}
            onClick={onClose}
            className={cn(NAV_ICON_BUTTON, "absolute inset-e-0 top-0 opacity-0 focus-visible:opacity-100 group-hover/item:opacity-100 touch-reveal")}
          >
            <Eye aria-hidden />
          </a>
        ) : null}
        {(drawer || open) && item.children.length > 0 ? (
          <ul data-nav-sub="" className={cn("flex min-w-0 flex-col", !drawer && "motion-safe:animate-nav-grow")}>
            {item.children.map((child) => (
              <li key={child.to}>
                <ShellLink
                  to={child.to}
                  preload="intent"
                  current={child === activeChild}
                  onClick={onClose}
                  className={cn(NAV_ROW, "ps-8 text-sidebar-muted-foreground")}
                >
                  {/* An app page's title is the app's own text (plain, never translated). */}
                  <span className="truncate">{child.label ?? t(child.key)}</span>
                  {child.badge === "reviews" ? <ReviewsNavBadge /> : null}
                </ShellLink>
              </li>
            ))}
          </ul>
        ) : null}
      </li>
    );
  };

  return (
    <>
      <PanelTop onClose={onClose} />
      {/* Only the list scrolls; Settings stays reachable on short screens. */}
      <div ref={list} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-2">
        <ul className="flex flex-col gap-0.5">{ungrouped.map(renderItem)}</ul>
        {groups.map((group) => {
          const items = nav.filter((item) => item.group === group);
          // Shopify's "Sales channels ›": the label opens the group's own settings; without that page it is a plain label.
          const to = items[0]?.groupTo;
          return (
            <div key={group} className="mt-4">
              {to ? (
                <ShellLink to={to} current={false} onClick={onClose} className={cn(NAV_ROW, "gap-1 text-caption font-medium text-sidebar-muted-foreground")}>
                  {t(group)}
                  <ChevronRight className="size-3! rtl:rotate-180" aria-hidden />
                </ShellLink>
              ) : (
                <p className="flex h-7 items-center px-2 text-caption font-medium text-sidebar-muted-foreground">{t(group)}</p>
              )}
              <ul className="flex flex-col gap-0.5">{items.map(renderItem)}</ul>
            </div>
          );
        })}
      </div>
      {/* Settings stays put under the list, a rule between them (as above the settings panel's user row), so a row the list cuts off never looks to run under it. */}
      {showSettings ? (
        <div className="shrink-0 border-t border-sidebar-border p-2">
          <ShellLink to={SETTINGS_ITEM.to} current={false} onClick={onClose} className={NAV_ROW}>
            <SETTINGS_ITEM.icon aria-hidden />
            <span className="truncate">{t("settings")}</span>
          </ShellLink>
        </div>
      ) : null}
    </>
  );
}

/** A section's rail icon: a flyout for one with sub-pages, else a tooltip. */
function RailIcon({ item, current, unread = 0 }: { item: VisibleNavItem; current: boolean; unread?: number }) {
  const t = useMessages(shellMessages);
  return (
    <ShellLink
      {...(item.children.length > 0 ? { "data-flyout": item.key } : { "data-tip": "" })}
      to={item.to}
      preload="intent"
      current={current}
      aria-label={unread > 0 ? t("inboxWithUnread", { count: unread }) : t(item.key)}
      className={cn(NAV_ICON_BUTTON, "relative")}
    >
      <item.icon aria-hidden />
      {unread > 0 ? <span aria-hidden className="absolute end-1 top-1 size-2 rounded-full bg-topbar-progress" /> : null}
    </ShellLink>
  );
}

/** Inbox on the rail: Shopify's unread dot (the panel badge's count), and the count in its name and tooltip. */
function InboxRailIcon(props: { item: VisibleNavItem; current: boolean }) {
  return <RailIcon {...props} unread={useInboxUnread()} />;
}

/**
 * The collapsed navigation: every section as an icon, groups set apart by a
 * rule. A section with sub-pages shows them in a flyout, the others a
 * tooltip (both NavFlyouts.tsx). `opensDrawer`: the window has no room for the
 * panel, so the top button opens it over the page.
 */
function Rail({ nav, showSettings, inSettings, opensDrawer }: { nav: VisibleNavItem[]; showSettings: boolean; inSettings: boolean; opensDrawer: boolean }) {
  const t = useMessages(shellMessages);
  const path = useLocation({ select: (location) => location.pathname });
  const { toggleCollapsed, drawerOpen, setDrawerOpen } = useShell();
  let lastGroup: string | undefined;
  return (
    <nav aria-label={t("mainNavigation")} className="flex h-full w-14 shrink-0 flex-col items-center pb-2">
      <div className="flex h-14 shrink-0 items-center">
        {opensDrawer ? (
          <button type="button" data-tip="" onClick={() => setDrawerOpen(true)} aria-label={t("toggleSidebar")} aria-expanded={drawerOpen} className={NAV_ICON_BUTTON}>
            <Menu aria-hidden />
          </button>
        ) : inSettings ? (
          <ShellLink to="/admin" current={false} aria-label={t("home")} className={NAV_ICON_BUTTON}>
            <Mark />
          </ShellLink>
        ) : (
          // The mark turns into the expand button under the pointer, as in Shopify.
          <button
            data-tip="keys"
            type="button"
            onClick={toggleCollapsed}
            aria-label={t("expandNavigation")}
            aria-keyshortcuts={ariaKeys("navigation")}
            className={cn(NAV_ICON_BUTTON, "group/expand")}
          >
            <span className="group-hover/expand:hidden group-focus-visible/expand:hidden">
              <Mark />
            </span>
            <PanelLeft className="hidden size-4 group-hover/expand:block group-focus-visible/expand:block" aria-hidden />
          </button>
        )}
      </div>
      <ul className="flex min-h-0 w-full flex-1 flex-col items-center gap-0.5 overflow-y-auto overscroll-contain">
        {nav.map((item) => {
          const divider = item.group !== lastGroup;
          lastGroup = item.group;
          return (
            <li key={item.key} className="flex flex-col items-center">
              {divider ? <span aria-hidden className="my-2 h-px w-4 bg-sidebar-border" /> : null}
              {item.badge === "inbox" ? (
                <InboxRailIcon item={item} current={!inSettings && isSectionActive(path, item)} />
              ) : (
                <RailIcon item={item} current={!inSettings && isSectionActive(path, item)} />
              )}
            </li>
          );
        })}
      </ul>
      {showSettings ? (
        <ShellLink data-tip="" to={SETTINGS_ITEM.to} current={inSettings} aria-label={t("settings")} className={cn(NAV_ICON_BUTTON, "mt-2")}>
          <SETTINGS_ITEM.icon aria-hidden />
        </ShellLink>
      ) : null}
    </nav>
  );
}

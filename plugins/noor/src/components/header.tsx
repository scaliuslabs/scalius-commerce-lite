// The header: announcements, then one bar with the menu, the logo and the
// actions, menus on computers and a drawer on phones. On a landing page it can
// turn into a campaign header: the logo and "Order now", nothing that leads
// away from the order.
//
// The store brings the behaviour: its disclosure script opens the menus (a
// button with `aria-expanded` per menu) and moves what does not fit the row
// into "More", every search control opens its live search, and its phone tab
// bar opens this drawer, which opens without JavaScript too.
import {
  CartCount,
  Image,
  Island,
  Slot,
  accountLink,
  menuDrawer,
  openCart,
  searchOpener,
  stickyHeader,
  t,
  type HeaderProps,
  type Renderable,
  type StorefrontMenuItem,
} from "@scalius/plugin-sdk/storefront";
import { Icon } from "./icons";
import { cx, text, type Context, type SkinSettings } from "./ui";

type Data = HeaderProps["data"];

/** Whether the homepage starts with a photo Noor draws, which white words can sit on. */
function startsWithPhoto(lead: NonNullable<Data["page"]>["lead"] | undefined): boolean {
  // The store's hero in Noor's skin draws only with a photo, and over it unless its words stand beside.
  if (lead?.kind === "core") return lead.type === "hero" && lead.skin?.id === "noor_hero" && lead.skin.settings.layout !== "split";
  if (lead?.kind !== "app" || lead.pluginId !== "scalius.noor" || lead.type !== "slideshow") return false;
  const slides = lead.settings?.slides;
  return Array.isArray(slides) && slides.some((slide) => typeof slide === "object" && Boolean(("image" in slide && slide.image) || ("phone_image" in slide && slide.phone_image)));
}

/** The announcements, one at a time: the island turns them, and each takes the room of the longest. */
function Announcements({ items, context }: { items: Array<{ text: string; link: string | null }>; context: Context }) {
  if (items.length === 0) return null;
  return (
    <ul class="noor-announce" aria-label={t(context, { en: "Announcements", bn: "ঘোষণা" })}>
      {items.map((item, index) => (
        <li inert={index !== 0}>{item.link ? <a href={item.link}>{item.text} <Icon name="arrow" size={13} /></a> : item.text}</li>
      ))}
    </ul>
  );
}

/** Where the page sits in the menu, for `aria-current`: the item is the page, or the page is inside it. */
type Current = (item: StorefrontMenuItem) => "page" | "true" | undefined;

/** A menu heading ("No link (heading only)") reaches the skin as "#": it names its links, it is not one. */
const linked = (item: StorefrontMenuItem) => item.url !== "" && item.url !== "#";

/** As the store marks its own menus: the same path, the query aside. */
function currentOn(page: string, store: string): Current {
  const base = URL.canParse(store) ? store : "https://store.invalid";
  const path = (url: string) => {
    if (!URL.canParse(url, base)) return null;
    const { origin, pathname } = new URL(url, base);
    return origin + pathname.replace(/\/$/, "");
  };
  const here = path(page);
  const isPage = (item: StorefrontMenuItem) => linked(item) && path(item.url) === here;
  const holdsPage = (item: StorefrontMenuItem): boolean => item.children.some((child) => isPage(child) || holdsPage(child));
  return (item) => (isPage(item) ? "page" : holdsPage(item) ? "true" : undefined);
}

/** The links of a menu, every level under its own. */
export function MenuLinks({ items, current, ...list }: { items: StorefrontMenuItem[]; current?: Current; "data-nav-more-list"?: "" }) {
  return (
    <ul {...list}>
      {items.map((item) => (
        <li>
          {linked(item) ? <a href={item.url} aria-current={current?.(item)}>{item.title}</a> : <span class="noor-menu-heading">{item.title}</span>}
          {item.children.length > 0 ? <MenuLinks items={item.children} current={current} /> : null}
        </li>
      ))}
    </ul>
  );
}

/** The menu on computers: a row of `limit` items, each opening its links in a panel, and the rest under "More". */
function MenuRow({ items, wide, limit, context, current }: { items: StorefrontMenuItem[]; wide: boolean; limit: number; context: Context; current: Current }) {
  const rest = items.slice(limit);
  const opens = (panel: string) => ({ "data-disclosure": "popup", "aria-expanded": "false", "aria-controls": panel });
  return (
    <ul class="noor-nav-list" data-nav-overflow>
      {items.slice(0, limit).map((item, index) => {
        const panel = `noor-nav-panel-${index}`;
        const parent = item.children.length > 0;
        const columns = wide && item.children.some((child) => child.children.length > 0);
        return (
          <li data-nav-index={String(index)} data-disclosure-item={parent ? "" : undefined}>
            {linked(item) ? (
              <a class={cx("noor-nav-link", parent && "has-toggle")} href={item.url} title={item.title} data-nav-link aria-current={current(item)}><span>{item.title}</span></a>
            ) : (
              // A heading is itself the button that opens its links.
              <button type="button" class="noor-nav-link noor-nav-heading" title={item.title} data-nav-link {...(parent ? opens(panel) : {})}>
                <span>{item.title}</span>{parent ? <Icon name="down" size={14} /> : null}
              </button>
            )}
            {parent && linked(item) ? (
              <button type="button" class="noor-nav-toggle" aria-label={t(context, { en: `${item.title} menu`, bn: `${item.title} মেনু` })} {...opens(panel)}>
                <Icon name="down" size={14} />
              </button>
            ) : null}
            {parent ? <div class={cx("noor-panel", columns && "is-wide")} id={panel} hidden><MenuLinks items={item.children} current={current} /></div> : null}
          </li>
        );
      })}
      {/* The store's script moves here what does not fit the row, as it is. */}
      <li data-nav-more data-disclosure-item hidden={rest.length === 0}>
        <button type="button" class="noor-nav-link noor-nav-more" data-nav-link aria-label={t(context, { en: "More menu items", bn: "আরও মেনু আইটেম" })} {...opens("noor-nav-more")}>
          <span>{t(context, { en: "More", bn: "আরও" })}</span><Icon name="down" size={14} />
        </button>
        <div class="noor-panel" id="noor-nav-more" hidden><MenuLinks items={rest} current={current} data-nav-more-list="" /></div>
      </li>
    </ul>
  );
}

/**
 * The menu in the phone drawer: each parent opens in place, and its list
 * starts with a link to its own page. The stylesheet draws the chevrons, so a
 * long menu costs a handful of elements per item.
 */
function DrawerMenu({ items, context, current, parent }: { items: StorefrontMenuItem[]; context: Context; current: Current; parent?: StorefrontMenuItem }) {
  return (
    <ul class={parent ? undefined : "noor-drawer-list"}>
      {parent && linked(parent) ? (
        <li><a href={parent.url} aria-current={current(parent) === "page" ? "page" : undefined}>{t(context, { en: `All ${parent.title}`, bn: `সব ${parent.title}` })}</a></li>
      ) : null}
      {items.map((item) => (
        <li>
          {item.children.length > 0 ? (
            <details>
              <summary><span>{item.title}</span></summary>
              <DrawerMenu items={item.children} context={context} current={current} parent={item} />
            </details>
          ) : linked(item) ? <a href={item.url} aria-current={current(item)}>{item.title}</a> : <span class="noor-menu-heading">{item.title}</span>}
        </li>
      ))}
    </ul>
  );
}

/** The languages of the page's market, one button each: the store keeps the choice and returns to this page. */
function Languages({ languages, context, class: className }: { languages: NonNullable<Data["market"]>["languages"]; context: Context; class?: string }) {
  if (!languages) return null;
  return (
    <form class={cx("noor-languages", className)} method="post" action={languages.action} aria-label={t(context, { en: "Language", bn: "ভাষা" })}>
      <input type="hidden" name="country_code" value={languages.country} />
      <input type="hidden" name="return_to" value={languages.returnTo} />
      {languages.options.map(({ locale, name, selected }) => selected
        ? <span lang={locale} aria-current="true">{name}</span>
        : <button type="submit" name="locale_code" value={locale} lang={locale}>{name}</button>)}
    </form>
  );
}

function Logo({ store, routes }: Pick<Data, "store" | "routes">) {
  const { logo, darkLogo, name } = store;
  const light = darkLogo && "noor-logo-light";
  return (
    <a class="noor-logo" href={routes.home} aria-label={name}>
      {logo ? <Image image={logo} alt={name} loading="eager" class={cx("noor-logo-img", light)} /> : <span class={cx("noor-logo-text", name.length > 18 && "is-long", light)}>{name}</span>}
      {/* CSS shows the one for the page's colours. Both load at once: a skin cannot know which the page opens with. */}
      {darkLogo ? <Image image={darkLogo} alt={name} loading="eager" class="noor-logo-img noor-logo-dark" /> : null}
    </a>
  );
}

export function Header({ data, settings, context }: HeaderProps<SkinSettings<"noor_header">>) {
  const { store, routes, menu } = data;
  const { layout, sticky, show_search: search } = settings;
  const own = (settings.announcements ?? []).flatMap((item) => (text(item.text) ? { text: item.text!, link: text(item.link) } : []));
  const announcements = own.length === 0 && data.announcement ? [{ text: data.announcement.text, link: data.announcement.url }] : own;
  const campaign = context.page.kind === "landing" && settings.landing_header === "campaign";
  const overPhoto = settings.transparent_home && context.page.kind === "home" && startsWithPhoto(data.page?.lead);
  const shell = (bar: Renderable, drawer?: Renderable) => (
    <div class={cx("noor-header-shell", sticky && "is-sticky", overPhoto && "is-transparent")} {...(sticky ? stickyHeader() : {})} style={{ "--noor-logo-width": `${store.logoWidth}px` }}>
      <Island name="header" hydrate="idle" class="noor-header-island">
        <header class={cx("noor-header", `is-${campaign ? "campaign" : layout}`)}>
          <Announcements items={campaign ? announcements.slice(0, 1) : announcements} context={context} />
          <div class="noor-header-bar">{bar}</div>
        </header>
      </Island>
      {drawer}
    </div>
  );
  const logo = <Logo store={store} routes={routes} />;
  if (campaign) {
    return shell(<>
      {logo}
      <div class="noor-header-end">
        <Slot name="header.actions" />
        <Island name="landing-link" hydrate="idle">
          <a class="noor-btn is-solid is-small" href={routes.search} data-noor-order-link
            data-order-label={text(settings.landing_label) ?? t(context, { en: "Order now", bn: "অর্ডার করুন" })}>
            {t(context, { en: "Shop", bn: "কেনাকাটা করুন" })}
          </a>
        </Island>
      </div>
    </>);
  }
  const words = { search: t(context, { en: "Search", bn: "খুঁজুন" }), menu: t(context, { en: "Main", bn: "প্রধান" }) };
  const opensSearch = { href: routes.search, "aria-haspopup": "dialog", ...searchOpener() } as const;
  const current = currentOn(context.page.path, store.url);
  return shell(<>
    <div class="noor-header-start">
      <button type="button" class="noor-icon-btn noor-phone-only" popovertarget="noor-drawer" aria-label={t(context, { en: "Open menu", bn: "মেনু খুলুন" })}>
        <Icon name="menu" size={22} />
      </button>
      {layout === "center" && search ? <a class="noor-search-trigger noor-desk-only" {...opensSearch}><Icon name="search" size={18} /><span>{words.search}</span></a> : null}
    </div>
    {logo}
    {menu.length > 0 ? (
      <nav class="noor-nav noor-desk-only" aria-label={words.menu}>
        <MenuRow items={menu} wide={settings.menu_style === "mega"} limit={layout === "center" ? 6 : 4} context={context} current={current} />
      </nav>
    ) : null}
    <div class="noor-header-end">
      <Languages languages={data.market?.languages} context={context} class="noor-desk-only" />
      {search ? <a class={cx("noor-icon-btn", layout === "center" && "noor-phone-only")} aria-label={words.search} {...opensSearch}><Icon name="search" size={21} /></a> : null}
      <Slot name="header.actions" />
      {settings.show_account ? (
        <a class="noor-icon-btn noor-desk-only" href={routes.account} {...accountLink()} aria-label={t(context, { en: "Account", bn: "অ্যাকাউন্ট" })}><Icon name="user" size={21} /></a>
      ) : null}
      <a class="noor-icon-btn" href={routes.cart} {...openCart()} aria-label={t(context, { en: "Cart", bn: "কার্ট" })}>
        <Icon name="bag" size={21} /><CartCount class="noor-cart-count" />
      </a>
    </div>
  </>, (
    <div id="noor-drawer" popover="auto" role="dialog" aria-modal="true" class={cx("noor-drawer", data.phoneNavigation?.menu === "drill" && "is-drill")}
      aria-label={t(context, { en: "Menu", bn: "মেনু" })} {...menuDrawer()}>
      <div class="noor-drawer-top">
        <span class="noor-drawer-title">{store.name}</span>
        <button type="button" class="noor-icon-btn" popovertarget="noor-drawer" popovertargetaction="hide" aria-label={t(context, { en: "Close menu", bn: "মেনু বন্ধ করুন" })}>
          <Icon name="close" size={22} />
        </button>
      </div>
      {/* Phones get one search: the bar's button, or this where the merchant took that away. */}
      {search ? null : <a class="noor-field is-opener" {...opensSearch}><Icon name="search" size={18} /><span>{t(context, { en: "Search products", bn: "পণ্য খুঁজুন" })}</span></a>}
      <nav class="noor-drawer-nav" aria-label={words.menu}><DrawerMenu items={menu} context={context} current={current} /></nav>
      <div class="noor-drawer-foot">
        <Languages languages={data.market?.languages} context={context} />
        <a href={routes.account} {...accountLink()}><Icon name="user" size={18} />{t(context, { en: "My account", bn: "আমার অ্যাকাউন্ট" })}</a>
      </div>
    </div>
  ));
}

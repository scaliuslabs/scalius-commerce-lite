// The header: announcements that scroll away, then one bar that stays: the
// logo, the menu and the actions on computers (the menu on a row of its own
// when it does not fit beside the logo), a drawer on phones with search,
// language and account at its foot, where a thumb is. On a landing page it can
// turn into a campaign header: the logo and "Order now", nothing that leads
// away from the order. On the buyer's own pages the same bar draws inert.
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
  type StorefrontImage,
  type StorefrontMenuItem,
} from "@scalius/plugin-sdk/storefront";
import { Icon } from "./icons";
import { cx, hand, text, type Context, type SkinSettings } from "./ui";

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
        <li inert={index !== 0}>{item.link ? <a href={item.link}>{item.text}</a> : item.text}</li>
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

/** At most this many entries stand in the row; the rest wait under "More". */
const ROW = 8;

/** About how wide words stand at 16 px in the text face, in pixels: a server cannot measure them. */
function wide(words: string): number {
  let width = 0;
  for (const letter of words) {
    width += letter === "\u09cd" ? -10 : /[\u0981-\u0983\u09bc-\u09cc\u09d7]/.test(letter) ? 3.5 : letter >= "\u0980" ? 10.5
      : /[mwMW]/.test(letter) ? 13 : /[A-Z&]/.test(letter) ? 10 : /[a-eghknopqsuvxyz0-9]/.test(letter) ? 8 : 4;
  }
  return width;
}

/**
 * How the bar stands on computers: the menu beside the logo from 64rem, from
 * 80rem, or on a row of its own. What the guess misses, "More" takes in.
 */
export function barFit(menu: StorefrontMenuItem[], logo: number, end: number): "fits-lg" | "fits-xl" | "is-two-rows" {
  const width = menu.reduce((sum, item) => sum + wide(item.title) + (item.children.length > 0 ? 44 : 24), logo + end);
  return width <= 960 ? "fits-lg" : width <= 1216 ? "fits-xl" : "is-two-rows";
}

/** The menu on computers: a row of `ROW` items, each opening its links in a panel, and the rest under "More". */
function MenuRow({ items, context, current }: { items: StorefrontMenuItem[]; context: Context; current: Current }) {
  const rest = items.slice(ROW);
  const opens = (panel: string) => ({ "data-disclosure": "popup", "aria-expanded": "false", "aria-controls": panel });
  return (
    <ul class="noor-nav-list" data-nav-overflow>
      {items.slice(0, ROW).map((item, index) => {
        const panel = `noor-nav-panel-${index}`;
        const parent = item.children.length > 0;
        // Links with links of their own stand in columns across the page; a plain list opens under its name.
        const columns = item.children.some((child) => child.children.length > 0);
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
            {parent ? (
              <div class={cx("noor-panel", columns && "is-wide")} id={panel} hidden>
                <MenuLinks items={item.children} current={current} />
                {/* The category's own photo, on the light table: a hidden lazy photo never loads. */}
                {columns && item.image ? <Image image={item.image} alt="" loading="lazy" sizes="12rem" class="noor-panel-photo" /> : null}
              </div>
            ) : null}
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

/** The same row on the buyer's own pages, where nothing opens over the page: each name leads to its page. */
function PlainRow({ items }: { items: StorefrontMenuItem[] }) {
  return <ul class="noor-nav-list">{items.filter(linked).slice(0, ROW).map((item) => <li><a class="noor-nav-link" href={item.url}><span>{item.title}</span></a></li>)}</ul>;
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

type Market = NonNullable<Data["market"]>;

/** The languages of the page's market, one button each: the store keeps the choice and returns to this page. */
function Languages({ languages, context }: { languages: Market["languages"]; context: Context }) {
  if (!languages) return null;
  return (
    <form class="noor-languages" method="post" action={languages.action} aria-label={t(context, { en: "Language", bn: "ভাষা" })}>
      <input type="hidden" name="country_code" value={languages.country} />
      <input type="hidden" name="return_to" value={languages.returnTo} />
      {languages.options.map(({ locale, name, selected }) => selected
        ? <span lang={locale} aria-current="true">{name}</span>
        : <button type="submit" name="locale_code" value={locale} lang={locale}>{name}</button>)}
    </form>
  );
}

/** Where the order goes: the countries the store sells to, each with its currency. */
function Countries({ market, context }: { market: Market; context: Context }) {
  const { selection } = market;
  if (!selection) return null;
  return (
    <form class="noor-countries" method="post" action={selection.action}>
      <input type="hidden" name="return_to" value={selection.returnTo} />
      <label>
        <span>{t(context, { en: "Deliver to", bn: "যে দেশে পৌঁছাবে" })}</span>
        <select name="country_code" autocomplete="country">
          {selection.countries.map(({ code, name, currency }) => <option value={code} selected={code === market.country}>{name} ({currency})</option>)}
        </select>
      </label>
      <button type="submit" class="noor-btn is-outline is-small">{t(context, { en: "Change", bn: "বদলান" })}</button>
    </form>
  );
}

/** Language and country behind one button that says what the page has now ("বাংলা · BDT"). */
function MarketMenu({ market, context }: { market: Data["market"]; context: Context }) {
  if (!market?.languages && !market?.selection) return null;
  const language = market.languages?.options.find((option) => option.selected);
  return (
    <div class="noor-market noor-desk-only" data-disclosure-item>
      <button type="button" class="noor-nav-link" data-disclosure="popup" aria-expanded="false" aria-controls="noor-market">
        <span class="noor-sr">{t(context, { en: "Language and country:", bn: "ভাষা ও দেশ:" })} </span>
        {language ? <span lang={language.locale} class="noor-any-script">{language.name}</span> : null}
        {market.selection ? <span>{language ? "· " : ""}{market.currency}</span> : null}
        <Icon name="down" size={14} />
      </button>
      <div class="noor-panel" id="noor-market" hidden>
        <Languages languages={market.languages} context={context} />
        <Countries market={market} context={context} />
      </div>
    </div>
  );
}

/** Near-square logos may stand taller than wide ones, so both weigh the same. */
const boxy = (logo: StorefrontImage) => Boolean(logo.width && logo.height && logo.width < logo.height * 1.6);

/**
 * The store's logo, or its name in type, for the light and the dark colours of
 * the page (CSS picks; both load at once, since a skin cannot know which the
 * page opens with). A logo without a version for a dark ground stands on a
 * light plate there: whatever read on the light page reads on it.
 */
export function Logo({ store, home, class: className, dark = false }: {
  store: { name: string; logo: StorefrontImage | null; darkLogo?: StorefrontImage | null };
  home: string;
  class: string;
  /** The ground is dark in both schemes. */
  dark?: boolean;
}) {
  const { logo, darkLogo, name } = store;
  const image = (source: StorefrontImage, extra?: string | false) => <Image image={source} alt={name} loading="eager" class={cx("noor-logo-img", boxy(source) && "is-boxy", extra)} />;
  const light = !dark && darkLogo && darkLogo.url !== logo?.url && "noor-logo-light";
  return (
    <a class={className} href={home} aria-label={name}>
      {dark && darkLogo ? image(darkLogo) : logo ? image(logo, light || (!darkLogo && (dark ? "is-plated" : "is-plated-dark")))
        : <span class={cx("noor-logo-text", name.length > 18 && "is-long", hand(name), light)}>{name}</span>}
      {light ? image(darkLogo!, "noor-logo-dark") : null}
    </a>
  );
}

export function Header({ data, settings, context }: HeaderProps<SkinSettings<"noor_header">>) {
  const { store, routes, menu } = data;
  const { sticky, show_search: search } = settings;
  const own = (settings.announcements ?? []).flatMap((item) => (text(item.text) ? { text: item.text!, link: text(item.link) } : []));
  const announcements = own.length === 0 && data.announcement ? [{ text: data.announcement.text, link: data.announcement.url }] : own;
  const campaign = context.page.kind === "landing" && settings.landing_header === "campaign";
  // The buyer's own pages keep no form, no script and nothing that opens but a drawer the store draws.
  const inert = context.page.kind === "buyer";
  const overPhoto = settings.transparent_home && context.page.kind === "home" && startsWithPhoto(data.page?.lead);
  const market = inert ? undefined : data.market;
  const logoRatio = store.logo?.width && store.logo.height ? store.logo.width / store.logo.height : 4;
  // The name at 28 px, the logo at its own width; then the icons, and the language button beside them.
  const fit = barFit(menu.slice(0, ROW), store.logo ? Math.min(store.logoWidth, logoRatio * (boxy(store.logo) ? 48 : 36)) : Math.min(384, wide(store.name) * 1.85),
    156 + (market?.languages || market?.selection ? 126 : 0));
  const layout = campaign ? "is-campaign" : settings.layout === "center" ? "is-center is-two-rows" : cx("is-start", fit);
  const shell = (bar: Renderable, drawer?: Renderable) => (
    <>
      <Announcements items={campaign ? announcements.slice(0, 1) : announcements} context={context} />
      <div class={cx("noor-header-shell", sticky && "is-sticky", overPhoto && "is-transparent", layout, menu.length > 0 && !campaign && "has-nav")} {...(sticky ? stickyHeader() : {})} style={{ "--noor-logo-width": `${store.logoWidth}px` }}>
        <Island name="header" hydrate="idle" class="noor-header-island">
          <header class="noor-header"><div class="noor-header-bar">{bar}</div></header>
        </Island>
        {drawer}
      </div>
    </>
  );
  const logo = <Logo store={store} home={routes.home} class="noor-logo" />;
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
    <button type="button" class={cx("noor-icon-btn noor-menu-btn", !(inert && menu.length > ROW) && "noor-phone-only")} popovertarget="noor-drawer" aria-label={t(context, { en: "Open menu", bn: "মেনু খুলুন" })}>
      <Icon name="menu" size={24} />
    </button>
    {logo}
    {menu.length > 0 ? (
      <nav class="noor-nav noor-desk-only" aria-label={words.menu}>
        {inert ? <PlainRow items={menu} /> : <MenuRow items={menu} context={context} current={current} />}
      </nav>
    ) : null}
    <div class="noor-header-end">
      <MarketMenu market={market} context={context} />
      {search ? <a class="noor-icon-btn" aria-label={words.search} {...opensSearch}><Icon name="search" size={24} /></a> : null}
      <Slot name="header.actions" />
      {settings.show_account ? (
        <a class="noor-icon-btn noor-desk-only" href={routes.account} {...accountLink()} aria-label={t(context, { en: "Account", bn: "অ্যাকাউন্ট" })}><Icon name="user" size={24} /></a>
      ) : null}
      <a class="noor-icon-btn" href={routes.cart} {...openCart()} aria-label={t(context, { en: "Cart", bn: "কার্ট" })}>
        <Icon name="bag" size={24} /><CartCount class="noor-cart-count" />
      </a>
    </div>
  </>, (
    // The store lifts the drawer out of the header on the buyer's own pages: it carries the shell's roles itself.
    <div id="noor-drawer" popover="auto" role="dialog" aria-modal="true" class={cx("noor-header-shell noor-drawer", data.phoneNavigation?.menu === "drill" && "is-drill")}
      aria-label={t(context, { en: "Menu", bn: "মেনু" })} {...menuDrawer()}>
      {/* On the buyer's own pages the store draws this bar around the drawer. */}
      {inert ? null : (
        <div class="noor-drawer-top">
          <span class="noor-drawer-title">{store.name}</span>
          <button type="button" class="noor-icon-btn" popovertarget="noor-drawer" popovertargetaction="hide" aria-label={t(context, { en: "Close menu", bn: "মেনু বন্ধ করুন" })}>
            <Icon name="close" size={24} />
          </button>
        </div>
      )}
      <nav class="noor-drawer-nav" aria-label={words.menu}><DrawerMenu items={menu} context={context} current={current} /></nav>
      {/* What a buyer looks for besides the menu stands at the foot, within the thumb's reach. */}
      <div class="noor-drawer-foot">
        <a class="noor-field" {...opensSearch}><Icon name="search" size={20} /><span>{t(context, { en: "Search products", bn: "পণ্য খুঁজুন" })}</span></a>
        <div class="noor-drawer-links">
          <a href={routes.account} {...accountLink()}><Icon name="user" size={20} />{t(context, { en: "My account", bn: "আমার অ্যাকাউন্ট" })}</a>
          {routes.trackOrder ? <a href={routes.trackOrder}><Icon name="truck" size={20} />{t(context, { en: "Track order", bn: "অর্ডার ট্র্যাক করুন" })}</a> : null}
        </div>
        {market ? <Languages languages={market.languages} context={context} /> : null}
        {market ? <Countries market={market} context={context} /> : null}
      </div>
    </div>
  ));
}

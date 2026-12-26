// The footer: an optional sign-up band, the store's identity, its words about
// itself and its contact beside its menus (two columns on phones), then the
// legal line with the payment methods it takes. A landing page in campaign
// mode gets only the legal line.

import { Image, Slot, editable, t, type FooterProps } from "@scalius/plugin-sdk/storefront";
import { MenuLinks } from "./header";
import { Icon, SocialIcon, socialNetworkName } from "./icons";
import { cx, digits, hand, text, type SkinSettings } from "./ui";

type Settings = SkinSettings<"noor_footer">;
type FooterStore = FooterProps<Settings>["data"]["store"];
type Logo = NonNullable<FooterStore["logo"]>;

/**
 * The footer's logo for the surface it sits on in each scheme. The dark
 * footer (`ink`, the store's ink) is dark in both schemes: the merchant's own
 * footer logo wins there (they chose it for the footer, drawn as it is), then
 * the store's logo for dark pages, then the main logo knocked out in white,
 * since it may be dark. The soft and plain footers follow the page:
 * light with the footer logo (the header's when there is none), dark while
 * the store paints its dark colours. `dark` is the image dark pages show
 * instead, set only when it differs; `knockout` names where the white
 * knockout applies.
 */
export function footerLogos(store: Pick<FooterStore, "logo" | "darkLogo" | "footerLogo">, tone: Settings["tone"]): { light: Logo | null; dark: Logo | null; knockout: "always" | "dark-pages" | null } {
  // The merchant's own footer logo, or null: then the header's logo stands in.
  const own = store.footerLogo;
  if (tone === "ink") {
    const light = own ?? store.darkLogo ?? store.logo;
    return { light, dark: null, knockout: !own && !store.darkLogo && light ? "always" : null };
  }
  const light = own ?? store.logo;
  if (store.darkLogo) return { light, dark: store.darkLogo.url !== light?.url ? store.darkLogo : null, knockout: null };
  return { light, dark: null, knockout: light ? "dark-pages" : null };
}

export function Footer({ data, settings, context }: FooterProps<Settings>) {
  const heading = text(settings.newsletter_heading);
  const payments = (settings.payments ?? []).flatMap((payment) => text(payment.name) ?? []);
  const { store } = data;
  const { tone } = settings;
  const logo = footerLogos(store, tone);
  const campaign = context.page.kind === "landing" && settings.landing_footer === "campaign";
  // The line written for this footer, else the store's own (Online store, Footer).
  const ownTagline = text(settings.tagline);
  const tagline = ownTagline ?? store.tagline;
  const legal = (
    <div class="noor-footer-legal">
      <p>
        © {digits(context, data.year)} {store.copyright ?? store.name}
        {data.policies.map((policy) => <><span aria-hidden="true"> · </span><a href={policy.url}>{policy.title}</a></>)}
      </p>
      {payments.length > 0 ? (
        <ul class="noor-payments" aria-label={t(context, { en: "We accept", bn: "আমরা গ্রহণ করি" })}>
          {payments.map((name) => <li>{name}</li>)}
        </ul>
      ) : null}
    </div>
  );
  // The store's country and language choices sit inside the campaign footer too, above its legal line.
  if (campaign) return <footer class={cx("noor-footer is-campaign", `tone-${tone}`)}><div class="noor-wrap"><Slot name="footer.columns" />{legal}</div></footer>;
  return (
    <footer class={cx("noor-footer", `tone-${tone}`)}>
      <div class="noor-wrap">
        {heading && data.newsletter ? (
          <section class="noor-footer-band" aria-labelledby="noor-footer-signup">
            <div>
              <h2 id="noor-footer-signup" class={cx("noor-h3", hand(heading))} {...editable(context, "newsletter_heading")}>{heading}</h2>
              {text(settings.newsletter_text) ? <p {...editable(context, "newsletter_text")}>{settings.newsletter_text}</p> : null}
            </div>
            <a class="noor-btn is-solid" href={data.routes.newsletter}>
              <span {...editable(context, "newsletter_button")}>{text(settings.newsletter_button) ?? t(context, { en: "Join the list", bn: "যুক্ত হন" })}</span>
              <Icon name="arrow" size={16} />
            </a>
          </section>
        ) : null}
        <div class="noor-footer-main" style={{ "--noor-menus": Math.max(1, Math.min(4, data.menus.length)) }}>
          <div class="noor-footer-brand">
            <a class="noor-footer-logo" href={data.routes.home} aria-label={store.name}>
              {logo.light ? (
                <Image image={logo.light} alt={store.name} class={cx("noor-logo-img", logo.dark && "noor-logo-light", logo.knockout === "always" && "is-knockout", logo.knockout === "dark-pages" && "is-knockout-dark")} />
              ) : <span class={cx("noor-logo-text", store.name.length > 18 && "is-long", logo.dark && "noor-logo-light")}>{store.name}</span>}
              {/* Dark pages show the store's logo for dark pages where the footer turns dark with them (CSS picks one). */}
              {logo.dark ? <Image image={logo.dark} alt={store.name} class="noor-logo-img noor-logo-dark" /> : null}
            </a>
            {tagline ? <p class="noor-footer-tagline" {...(ownTagline ? editable(context, "tagline") : {})}>{tagline}</p> : null}
            {store.about ? <p class="noor-footer-about">{store.about}</p> : null}
            <ul class="noor-contact">
              {store.phone ? <li><Icon name="phone" size={16} /><a href={`tel:${store.phone.replace(/[^\d+]/g, "")}`}><bdi dir="ltr">{digits(context, store.phone)}</bdi></a></li> : null}
              {store.email ? <li><Icon name="mail" size={16} /><a href={`mailto:${store.email}`}>{store.email}</a></li> : null}
              {store.address ? <li><Icon name="pin" size={16} /><span>{store.address}</span></li> : null}
            </ul>
            {store.social.length > 0 ? (
              <ul class="noor-social">
                {/* The store's profiles as saved: its label names the link, its icon from Files replaces the glyph. */}
                {store.social.map((link) => {
                  const name = link.label?.trim() || socialNetworkName(link.network) || t(context, { en: "Social", bn: "সোশ্যাল" });
                  return (
                    <li>
                      <a href={link.url} rel="noopener" target="_blank" aria-label={name} title={name}>
                        {link.icon ? <Image image={link.icon} alt="" class="noor-social-icon" /> : <SocialIcon network={link.network} label={name} />}
                      </a>
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </div>
          {data.menus.map((menu) => (
            <nav class="noor-footer-menu" aria-label={menu.title}>
              <h2>{menu.title}</h2>
              <MenuLinks items={menu.items} />
            </nav>
          ))}
        </div>
        <Slot name="footer.columns" />
        {legal}
      </div>
    </footer>
  );
}

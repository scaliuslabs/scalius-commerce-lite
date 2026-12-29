// The footer: who the shop is, how to reach it, its menus and the sign-up,
// side by side on computers, then one legal line with the payment methods it
// takes. Few parts stand in one row; with three menus or more the menus get a
// row of their own, on the same columns. A landing page in campaign mode gets only the legal line.

import { Image, Slot, editable, t, type FooterProps } from "@scalius/plugin-sdk/storefront";
import { Logo, MenuLinks } from "./header";
import { Icon, SocialIcon, socialNetworkName } from "./icons";
import { cx, digits, text, type SkinSettings } from "./ui";

type Settings = SkinSettings<"noor_footer">;

export function Footer({ data, settings, context }: FooterProps<Settings>) {
  const heading = text(settings.newsletter_heading);
  const payments = (settings.payments ?? []).flatMap((payment) => text(payment.name) ?? []);
  const { store } = data;
  const { tone } = settings;
  const ink = tone === "ink";
  // A logo the merchant made for the footer stands on the dark ground as it is; the header's file, chosen again, is the header's.
  const own = store.footerLogo?.url === store.logo?.url ? null : store.footerLogo;
  const campaign = context.page.kind === "landing" && settings.landing_footer === "campaign";
  // The line written for this footer, else the store's own (Online store, Footer).
  const ownTagline = text(settings.tagline);
  const tagline = ownTagline ?? store.tagline;
  const legal = (
    <div class="noor-footer-legal">
      <p>© {digits(context, data.year)} {store.copyright ?? store.name}</p>
      {data.policies.length > 0 ? <ul>{data.policies.map((policy) => <li><a href={policy.url}>{policy.title}</a></li>)}</ul> : null}
      {payments.length > 0 ? (
        <ul class="noor-payments" aria-label={t(context, { en: "We accept", bn: "আমরা গ্রহণ করি" })}>{payments.map((name) => <li>{name}</li>)}</ul>
      ) : null}
    </div>
  );
  // The store's country and language choices sit inside the campaign footer too, above its legal line.
  if (campaign) return <footer class={cx("noor-footer is-campaign", `tone-${tone}`)}><div class="noor-wrap"><Slot name="footer.columns" />{legal}</div></footer>;
  const contact = [
    store.phone ? <a href={`tel:${store.phone.replace(/[^\d+]/g, "")}`}><bdi dir="ltr">{digits(context, store.phone)}</bdi></a> : null,
    store.email ? <a href={`mailto:${store.email}`}>{store.email}</a> : null,
    store.address ? <span>{store.address}</span> : null,
  ].filter((line) => line !== null);
  const letter = heading && data.newsletter ? (
    <section class="noor-footer-letter">
      <h2 {...editable(context, "newsletter_heading")}>{heading}</h2>
      {text(settings.newsletter_text) ? <p {...editable(context, "newsletter_text")}>{settings.newsletter_text}</p> : null}
      <a class="noor-btn is-outline" href={data.routes.newsletter}>
        <span {...editable(context, "newsletter_button")}>{text(settings.newsletter_button) ?? t(context, { en: "Join the list", bn: "যুক্ত হন" })}</span>
        <Icon name="arrow" size={20} />
      </a>
    </section>
  ) : null;
  const rowOfMenus = data.menus.length > 2;
  const columns = data.menus.length > 3 ? 4 : 3;
  return (
    <footer class={cx("noor-footer", `tone-${tone}`)}>
      <div class="noor-wrap">
        <div class={cx("noor-footer-main", rowOfMenus && "has-menu-row")}
          style={rowOfMenus ? { "--cols": columns, "--lead": columns - Number(contact.length > 0) - Number(letter !== null) } : undefined}>
          <div class="noor-footer-brand">
            <Logo store={{ ...store, logo: own ?? store.logo, darkLogo: ink && own ? own : store.darkLogo }} home={data.routes.home} class="noor-footer-logo" dark={ink} />
            {tagline ? <p class="noor-footer-tagline" {...(ownTagline ? editable(context, "tagline") : {})}>{tagline}</p> : null}
            {store.about ? <p class="noor-footer-about">{store.about}</p> : null}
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
          {contact.length > 0 ? (
            <section class="noor-footer-contact">
              <h2>{t(context, { en: "Contact", bn: "যোগাযোগ" })}</h2>
              <ul>{contact.map((line) => <li>{line}</li>)}</ul>
            </section>
          ) : null}
          {rowOfMenus ? letter : null}
          {data.menus.map((menu) => (
            <nav class="noor-footer-menu" aria-label={menu.title}>
              <h2>{menu.title}</h2>
              <MenuLinks items={menu.items} />
            </nav>
          ))}
          {rowOfMenus ? null : letter}
        </div>
        <Slot name="footer.columns" />
        {legal}
      </div>
    </footer>
  );
}

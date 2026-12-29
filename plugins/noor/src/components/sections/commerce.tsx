// The app's selling parts: one product, shop the look (a photo with points
// beside its products, a skin of the store's lookbook), and the clock of an
// offer with a real end.

import {
  Image,
  Island,
  Price,
  quickAdd,
  storeTime,
  t,
  type SectionProps,
  type StorefrontImage,
  type StorefrontProductCard,
} from "@scalius/plugin-sdk/storefront";
import { Icon } from "../icons";
import { Button, Empty, Rail, Section, SectionHead, Stars, choice, cx, digits, zeroDigit, ratingLabel, ratingValue, reviewCount, hand, saleBadge, text, type Context } from "../ui";
import { ProductPhoto } from "../photo";
import type { Words } from "./content";

/** What the button of a product says: it goes in as it is, or a choice comes first. */
function actionWords({ quickAdd: adds, needsOptions }: Pick<StorefrontProductCard, "quickAdd" | "needsOptions">, context: Context): string {
  return adds ? t(context, { en: "Add to cart", bn: "কার্টে যোগ করুন" })
    : needsOptions ? t(context, { en: "Choose options", bn: "অপশন বাছুন" }) : t(context, { en: "View details", bn: "বিস্তারিত দেখুন" });
}

// ── One product ──────────────────────────────────────────────────────────

export interface FeaturedSettings {
  product: StorefrontProductCard | null;
  /** The shop's best seller, until the merchant picks a product. */
  products: StorefrontProductCard[];
  eyebrow: string | null;
  heading: string | null;
  text: string | null;
  image: StorefrontImage | null;
  points: Array<{ text: string | null }>;
  button: string | null;
  image_side: string;
  tone: string;
  spacing: string;
}

export function FeaturedProduct({ settings, context }: SectionProps<FeaturedSettings>) {
  const product = settings.product ?? settings.products[0];
  if (!product) return <Empty context={context} words={{ en: "Shows your best seller once something is sold, or the product you choose here.", bn: "কিছু বিক্রি হলে সবচেয়ে বেশি বিক্রি হওয়া পণ্যটি দেখাবে, অথবা এখানে যে পণ্যটি বাছবেন।" }} />;
  const heading = text(settings.heading) ?? product.title;
  const eyebrow = text(settings.eyebrow) ?? (settings.product ? null : t(context, { en: "Best seller", bn: "সবচেয়ে বেশি বিক্রি" }));
  const points = settings.points.flatMap((point) => (text(point.text) ? [text(point.text)!] : []));
  return (
    <Section name="feature" tone={settings.tone} space={settings.spacing}>
      <div class={cx("noor-split", settings.image_side === "end" && "is-flipped")}>
        <a class="noor-split-media noor-table" href={product.url} tabindex="-1" aria-hidden="true">
          {settings.image ? <Image image={settings.image} sizes="(min-width: 48rem) 50vw, 100vw" alt="" class="noor-cover" />
            : <ProductPhoto image={product.image} title={product.title} sizes="(min-width: 48rem) 50vw, 100vw" />}
          {product.percentOff ? saleBadge(context, product.percentOff) : null}
        </a>
        <div class="noor-split-copy">
          {eyebrow ? <p class="noor-eyebrow">{eyebrow}</p> : null}
          <h2 class={cx("noor-h2", hand(heading))}><a href={product.url}>{heading}</a></h2>
          {product.rating ? (
            <p class="noor-rating-line">
              <Stars value={product.rating.average} label={ratingLabel(context, product.rating.average, product.rating.count)} />
              <span>{ratingValue(context, product.rating.average)} · {reviewCount(context, product.rating.count)}</span>
            </p>
          ) : null}
          <Price price={product.price} compareAt={product.compareAt} from={product.priceVaries} context={context} class="noor-price is-large" />
          {text(settings.text) ? <p class="noor-lede">{settings.text}</p> : null}
          {points.length > 0 ? <ul class="noor-points">{points.map((point) => <li>{point}</li>)}</ul> : null}
          <div class="noor-actions-row">
            {product.soldOut
              ? <span class="noor-pill">{t(context, { en: "Sold out", bn: "স্টক শেষ" })}</span>
              : <a class="noor-btn is-solid" {...quickAdd(product)}><span>{text(settings.button) ?? actionWords(product, context)}</span></a>}
            {product.quickAdd || product.soldOut ? <a class="noor-more" href={product.url}>{t(context, { en: "View details", bn: "বিস্তারিত দেখুন" })}</a> : null}
          </div>
        </div>
      </div>
    </Section>
  );
}

// ── Shop the look ────────────────────────────────────────────────────────

export interface LookSettings extends Words {
  image: StorefrontImage | null;
  hotspots: Array<{ x: number | null; y: number | null; title: string | null; text: string | null; link: string | null }>;
  products: StorefrontProductCard[];
  image_side: string;
  tone: string;
  spacing: string;
}

/**
 * Where a point's card opens, from the point's place on the photo (left and
 * top in percent of the photo itself, so they never mirror): from a point
 * near the left or right edge the card runs inwards, from one in the lower
 * half it opens above, so the card and its link stay over the photo.
 */
export function spotPlacement(x: number, y: number): string[] {
  return [x < 34 ? "at-left" : x > 66 ? "at-right" : null, y > 50 ? "at-bottom" : null].filter((name): name is string => name !== null);
}

export function ShopTheLook({ settings, context }: SectionProps<LookSettings>) {
  if (!settings.image) return null;
  const spots = settings.hotspots.filter((spot) => text(spot.title)).map((spot) => ({
    ...spot, x: Math.max(8, Math.min(92, spot.x ?? 50)), y: Math.max(6, Math.min(94, spot.y ?? 50)),
  }));
  return (
    <Section name="look" tone={settings.tone} space={settings.spacing}>
      <div class={cx("noor-split is-look", settings.image_side === "end" && "is-flipped")}>
        <div class="noor-split-media noor-look-media">
          <Image image={settings.image} sizes="(min-width: 48rem) 50vw, 100vw" class="noor-cover" />
          {spots.map((spot, index) => (
            <details class={cx("noor-spot", ...spotPlacement(spot.x, spot.y))} style={{ left: `${spot.x}%`, top: `${spot.y}%` }}>
              {/* Its name is the number it shows, then the product's title. */}
              <summary><span>{digits(context, index + 1)}</span><span class="noor-sr"> {spot.title}</span></summary>
              <div class="noor-spot-card">
                <strong>{spot.title}</strong>
                {text(spot.text) ? <p>{spot.text}</p> : null}
                {text(spot.link) ? <a href={spot.link!} class="noor-more">{t(context, { en: "View", bn: "দেখুন" })}</a> : null}
              </div>
            </details>
          ))}
        </div>
        <div class="noor-split-copy noor-look-side">
          <SectionHead eyebrow={text(settings.eyebrow)} heading={text(settings.heading)} body={text(settings.text)}
            link={text(settings.link)} linkLabel={text(settings.label)} context={context} />
          {settings.products.length > 0 ? (
            <ul class="noor-goods">
              {settings.products.map((product) => (
                <li>
                  <a href={product.url}>
                    <span class="noor-table"><ProductPhoto image={product.image} title={product.title} sizes="72px" /></span>
                    <span><span class={hand(product.title) || undefined}>{product.title}</span><Price price={product.price} compareAt={product.compareAt} from={product.priceVaries} context={context} class="noor-price" /></span>
                  </a>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </div>
    </Section>
  );
}

// ── A running offer ──────────────────────────────────────────────────────

/**
 * An end time the merchant typed (`2026-12-31` or `2026-12-31 18:00`) in the
 * store's time zone, as epoch ms; null when it is not one. A date alone ends
 * at the end of that day.
 */
export function countdownEnd(value: string | null, timeZone: string): number | null {
  const match = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2}))?$/.exec(value?.trim() ?? "");
  if (!match) return null;
  const [, date, hour, minute] = match;
  const at = (zone: string) => storeTime({ store: { timeZone: zone } }, date!, Number(hour ?? 23), Number(minute ?? 59));
  // An unknown zone counts in UTC (an impossible date is null in every zone).
  const end = at(timeZone) ?? at("UTC");
  return end === null || hour !== undefined ? end : end + 59_000;
}

export function Countdown({ end, context, size = "m" }: { end: number; context: Context; size?: "s" | "m" }) {
  const units = [
    { key: "days", en: "Days", bn: "দিন" },
    { key: "hours", en: "Hrs", bn: "ঘণ্টা" },
    { key: "minutes", en: "Min", bn: "মিনিট" },
    { key: "seconds", en: "Sec", bn: "সেকেন্ড" },
  ];
  return (
    <Island name="countdown" hydrate="idle" props={{ end, ...(zeroDigit(context) === "0" ? {} : { zero: zeroDigit(context) }) }} class={cx("noor-timer", `is-${size}`)}>
      <ol class="noor-timer-list" aria-live="off">
        {units.map((unit) => (
          <li><span class="noor-timer-value" data-unit={unit.key}>--</span><span class="noor-timer-label">{t(context, unit)}</span></li>
        ))}
      </ol>
    </Island>
  );
}

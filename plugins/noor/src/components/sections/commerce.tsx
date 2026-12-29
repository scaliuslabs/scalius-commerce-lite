// Noor's selling sections: products (a grid, a row, tabs), one product, shop
// the look (a photo with points beside its products), categories and photo
// cards as tiles, large photo links, and a running offer with its real end.
// All but the one product draw a section of the store's (../skins.tsx).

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
import { Products, actionWords } from "../card";
import { ProductPhoto } from "../photo";
import type { Words } from "./content";

// ── Products ─────────────────────────────────────────────────────────────

export interface ShowcaseSettings extends Words {
  tabs: Array<{ label: string | null; products: StorefrontProductCard[] }>;
  layout: string;
  columns: number;
  tone: string;
  spacing: string;
  /** The page's lead section (a skin of a core section passes the host's `aboveFold`): the first tab's first row loads eagerly. */
  eager?: boolean;
}

/**
 * Whole rows as a grid. A list that would end in a broken row moves in one
 * row instead, and one shorter than a row stands beside its heading.
 */
export function ProductShowcase({ settings, context, instanceId }: SectionProps<ShowcaseSettings>) {
  const tabs = settings.tabs
    .map((tab) => ({ label: text(tab.label), products: tab.products }))
    .filter((tab) => tab.products.length > 0);
  if (tabs.length === 0) return null;
  const heading = text(settings.heading);
  const columns = Math.max(2, Math.min(6, Math.round(settings.columns) || 4));
  const grid = choice(settings.layout, ["grid", "row"] as const, "grid") === "grid";
  const first = tabs[0]!.products;
  const few = tabs.length === 1 && first.length < columns && first.length <= 3;
  const list = (products: StorefrontProductCard[], lead: boolean) => (
    <Products products={products} context={context} label={heading} eager={settings.eager === true && lead}
      row={!few && (!grid || products.length % columns !== 0)} columns={few ? products.length : columns} />
  );
  const head = (
    <SectionHead eyebrow={text(settings.eyebrow)} heading={heading} body={text(settings.text)}
      link={text(settings.link)} linkLabel={text(settings.label)} context={context} />
  );
  return (
    <Section name="showcase" tone={settings.tone} space={settings.spacing}>
      {few ? <div class={cx("noor-few", `count-${first.length}`)}>{head ?? <span />}{list(first, true)}</div> : tabs.length === 1 ? <>{head}{list(first, true)}</> : (
        <>
          {head}
          <div class="noor-tabs">
            <div class="noor-tablist" role="radiogroup" aria-label={heading ?? t(context, { en: "Products", bn: "পণ্য" })}>
              {tabs.map((tab, index) => (
                <label class="noor-tab">
                  <input type="radio" name={`noor-tab-${instanceId}`} value={String(index)} checked={index === 0} class="noor-tab-input" />
                  <span>{tab.label ?? digits(context, index + 1)}</span>
                </label>
              ))}
            </div>
            {tabs.map((tab, index) => <div class="noor-tabpanel" data-panel={String(index)}>{list(tab.products, index === 0)}</div>)}
          </div>
        </>
      )}
    </Section>
  );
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
  const products = settings.products.length === 3 ? settings.products.slice(0, 2) : settings.products;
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
          {products.length > 0 ? <Products products={products} context={context} columns={2} look={{ action: "icon", sizes: "(min-width: 48rem) 22vw, 46vw" }} /> : null}
        </div>
      </div>
    </Section>
  );
}

// ── Tiles ────────────────────────────────────────────────────────────────

export interface TilesSettings extends Words {
  tiles: Array<{ image: StorefrontImage | null; title: string | null; subtitle: string | null; link: string | null }>;
  layout: string;
  tone: string;
  spacing: string;
}

/** The most tiles a layout holds: a mosaic is one screen of eight cells. */
const MOSAIC_MAX = 8;

/**
 * Categories or photo cards: a row (six across, the rest under a finger), a
 * mosaic without a hole for any count to eight, circles, or cards to read.
 * A tile without a photo is its name on the light table.
 */
export function CollectionTiles({ settings, context }: SectionProps<TilesSettings>) {
  const layout = choice(settings.layout, ["row", "mosaic", "circles", "journal"] as const, "row");
  const named = settings.tiles.filter((tile) => text(tile.title));
  const tiles = layout === "mosaic" ? named.slice(0, MOSAIC_MAX) : named;
  if (tiles.length === 0) return null;
  const heading = text(settings.heading);
  const across = { row: Math.min(tiles.length, 6), mosaic: 4, circles: 7, journal: Math.min(tiles.length, 3) }[layout];
  const sizes = layout === "circles" ? "160px" : `(min-width: 64rem) ${Math.ceil(100 / across)}vw, ${tiles.length === 1 ? 100 : 48}vw`;
  const list = (
    <ul class={cx("noor-tiles", `is-${layout}`, `count-${Math.min(tiles.length, MOSAIC_MAX)}`, tiles.every((tile) => !tile.image) && "is-names")}
      style={{ "--n-count": tiles.length }} data-track={layout === "mosaic" ? undefined : ""} tabindex={layout === "mosaic" ? undefined : "0"}>
      {tiles.map((item, index) => {
        const body = (
          <>
            <span class="noor-tile-photo" aria-hidden="true">{item.image
              ? <Image image={item.image} alt="" class="noor-cover" sizes={layout === "mosaic" && index === 0 ? "(min-width: 64rem) 50vw, 100vw" : sizes} />
              : layout === "circles" ? <span class="noor-plate is-letter">{[...item.title!.trim()][0]}</span>
                : <span class={cx("noor-plate", hand(item.title))}><span>{item.title}</span></span>}</span>
            <span class="noor-tile-copy">
              <span class={cx("noor-tile-title", hand(item.title))}>{item.title}</span>
              {text(item.subtitle) && layout !== "circles" ? <span class="noor-tile-sub">{item.subtitle}</span> : null}
            </span>
          </>
        );
        return <li class={cx("noor-tile", !item.image && "is-plate")} data-slide>{text(item.link) ? <a href={item.link!}>{body}</a> : <div>{body}</div>}</li>;
      })}
    </ul>
  );
  return (
    <Section name="tiles" tone={settings.tone} space={settings.spacing}>
      <SectionHead eyebrow={text(settings.eyebrow)} heading={heading} body={text(settings.text)} link={text(settings.link)} linkLabel={text(settings.label)} context={context} />
      {layout === "mosaic" ? list : <Rail label={heading ?? t(context, { en: "Categories", bn: "ক্যাটাগরি" })} context={context}>{list}</Rail>}
    </Section>
  );
}

// ── Large photo links ────────────────────────────────────────────────────

export interface PromosSettings extends Words {
  items: Array<{ image: StorefrontImage | null; title: string | null; link: string | null }>;
  height: string;
  tone: string;
  spacing: string;
}

export function PromoTiles({ settings, context }: SectionProps<PromosSettings>) {
  const items = settings.items.filter((item) => item.image);
  if (items.length === 0) return null;
  const sizes = items.length === 1 ? "100vw" : "(min-width: 48rem) 50vw, 100vw";
  return (
    <Section name="promos" tone={settings.tone} space={settings.spacing}>
      <SectionHead eyebrow={text(settings.eyebrow)} heading={text(settings.heading)} body={text(settings.text)} link={text(settings.link)} linkLabel={text(settings.label)} context={context} />
      <ul class={cx("noor-promos", `count-${Math.min(items.length, 5)}`, `h-${choice(settings.height, ["s", "m", "l"] as const, "m")}`)}>
        {items.map((item) => {
          const title = text(item.title);
          const body = (
            <>
              <Image image={item.image} alt="" class="noor-cover" sizes={sizes} />
              {title ? <span class={cx("noor-promo-title", hand(title))}>{title}</span> : null}
            </>
          );
          return <li class={cx("noor-promo", title && "has-words")}>{text(item.link) ? <a href={item.link!}>{body}</a> : <div>{body}</div>}</li>;
        })}
      </ul>
    </Section>
  );
}

// ── A running offer ──────────────────────────────────────────────────────

export interface CountdownSettings extends Words {
  image: StorefrontImage | null;
  /** When the offer ends, as epoch ms: a running promotion's end. */
  end: number | null;
  tone: string;
  spacing: string;
}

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

export function PromoCountdown({ settings, context }: SectionProps<CountdownSettings>) {
  const heading = text(settings.heading);
  if (!heading) return null;
  return (
    <Section name="sale" tone={settings.tone} space={settings.spacing}>
      <div class={cx("noor-sale", settings.image && "noor-split")}>
        {settings.image ? <div class="noor-split-media"><Image image={settings.image} alt="" class="noor-cover" sizes="(min-width: 48rem) 50vw, 100vw" /></div> : null}
        <div class="noor-sale-copy">
          <div class="noor-head-copy">
            {text(settings.eyebrow) ? <p class="noor-eyebrow">{settings.eyebrow}</p> : null}
            <h2 class={cx("noor-h2", hand(heading))}>{heading}</h2>
            {text(settings.text) ? <p class="noor-lede">{settings.text}</p> : null}
          </div>
          {settings.end ? <Countdown end={settings.end} context={context} /> : null}
          {text(settings.label) && text(settings.link) ? <Button href={settings.link!} context={context}>{settings.label}</Button> : null}
        </div>
      </div>
    </Section>
  );
}

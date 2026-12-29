// The product page: the photos on the light table, and beside them one column
// that stays in view with all a buyer asks in the order of asking: what it is,
// what it costs, which one, when it comes, and, folded, the rest. The store
// draws the form, the reviews and the related products with its own rules;
// Noor draws the photos and the folds from the page's data.
import { BuyForm, Image, Island, ProductModule, Recommendations, Reviews, formatNumber, raw, t, type ProductMainProps, type Renderable, type StorefrontProductMedia, type StorefrontSpecification } from "@scalius/plugin-sdk/storefront";
import { Icon } from "./icons";
import { ProductPhoto } from "./photo";
import { cx, digits, hand, text, type Context, type SkinSettings } from "./ui";

type Product = ProductMainProps["data"]["product"];

/** "1:05", in the page's digits. */
function clock(context: Context, ms: number): string {
  const seconds = Math.round(ms / 1000);
  return digits(context, `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`);
}

/** The photo each SKU stands on, by its place in `media`; SKUs without a photo of their own keep the one shown. */
function skuPhotos({ media, variants }: Product): Record<string, number> {
  return Object.fromEntries(variants.flatMap(({ id, image }) => {
    const at = image ? media.findIndex((item) => item.url === image.url && !item.video) : -1;
    return at < 0 ? [] : [[id, at]];
  }));
}

/**
 * The photos: a row to swipe on phones and tablets, on computers the first
 * large and the rest two and two. Every photo is a link to its file, which
 * the `photos` island opens in place, large, on the same table; the chosen
 * SKU's photo comes first.
 */
function Photos({ product, context }: { product: Product; context: Context }) {
  const { media, title } = product;
  if (media.length === 0) return <div class="noor-photos-none noor-table" aria-hidden="true"><ProductPhoto image={null} title={title} /></div>;
  const skus = skuPhotos(product);
  const opening = skus[(product.variants.find((variant) => variant.available) ?? product.variants[0])?.id ?? ""] ?? 0;
  const order = media.map((_, index) => index).sort((a, b) => Number(b === opening) - Number(a === opening));
  const total = formatNumber(context, media.length);
  const frame = (item: StorefrontProductMedia, index: number, place: number) => {
    const number = formatNumber(context, index + 1);
    // A wide photo that has the row to itself lies in a frame of its own shape, not on an empty table.
    const shape = item.width && item.height && item.width > item.height ? { "--shape": `${item.width} / ${item.height}` } : undefined;
    return (
      <li class="noor-table" style={shape} data-photo={index} data-at={`${formatNumber(context, place + 1)} / ${total}`}>
        <a href={item.video?.url ?? item.url} {...(item.video ? { "data-video": "" } : { "data-zoom": "" })}
          aria-label={item.video
            ? t(context, { en: `Play the video of ${title}`, bn: `${title}: ভিডিও চালান` })
            : t(context, { en: `Photo ${number} of ${total}, open large`, bn: `${total}টি ছবির ${number} নম্বর, বড় করে দেখুন` })}>
          <Image image={item} loading={place === 0 ? "eager" : "lazy"} class="noor-photo"
            sizes={place === 0 ? "(min-width: 1360px) 740px, (min-width: 1024px) 55vw, (min-width: 768px) 48vw, 100vw" : "(min-width: 1360px) 360px, (min-width: 1024px) 27vw, (min-width: 768px) 48vw, 100vw"} />
          {item.video ? <span class="noor-photos-play"><Icon name="play" size={20} />{item.video.durationMs ? clock(context, item.video.durationMs) : null}</span> : null}
        </a>
      </li>
    );
  };
  return (
    <Island name="photos" hydrate="load" class="noor-photos-island" props={{ skus: new Set(Object.values(skus)).size > 1 ? skus : {} }}>
      <ul class="noor-photos" data-track aria-label={t(context, { en: "Photos", bn: "ছবি" })}>{order.map((index, place) => frame(media[index]!, index, place))}</ul>
      {media.length > 1 ? <p class="noor-photos-count" data-count dir="ltr" aria-hidden="true">{`${formatNumber(context, 1)} / ${total}`}</p> : null}
      <div hidden data-words
        data-view={t(context, { en: `Photos of ${title}`, bn: `${title}: ছবি` })}
        data-close={t(context, { en: "Close", bn: "বন্ধ করুন" })}
        data-previous={t(context, { en: "Previous photo", bn: "আগের ছবি" })}
        data-next={t(context, { en: "Next photo", bn: "পরের ছবি" })}>
        <Icon name="close" /><Icon name="back" /><Icon name="arrow" />
      </div>
    </Island>
  );
}

/** One question a buyer may have, its answer a press away. */
function Fold({ title, open = false, children }: { title: string; open?: boolean; children: Renderable }) {
  return (
    <details class="noor-fold" open={open}>
      <summary><h2>{title}</h2><Icon name="down" size={20} /></summary>
      <div class="noor-fold-body">{children}</div>
    </details>
  );
}

/** A specification's value, its number in the page's digits. */
function specification(context: Context, { value, unit }: StorefrontSpecification): string {
  const number = Number(unit && value.endsWith(unit) ? value.slice(0, -unit.length) : Number.NaN);
  return Number.isFinite(number) ? `${formatNumber(context, number, { maximumFractionDigits: 6 })} ${unit}` : value;
}

/** The product's specifications under their groups. */
function Specifications({ rows, context }: { context: Context; rows: NonNullable<Product["specifications"]> }) {
  return (
    <dl class="noor-facts">
      {rows.map((row, index) => (
        <>
          {row.group && row.group !== rows[index - 1]?.group ? <div class="is-group"><dt>{row.group}</dt></div> : null}
          <div><dt>{row.label}</dt><dd>{specification(context, row)}</dd></div>
        </>
      ))}
    </dl>
  );
}

/** A name longer than this is a sentence and is set as one, so the price stays near. */
const LONG_NAME = 60;
/** A long description starts folded: the buttons and the other answers stay near. */
const LONG_DESCRIPTION = 2400;

export function ProductPage({ settings, data, context }: ProductMainProps<SkinSettings<"noor_product">>) {
  const { product } = data;
  const crumbs = settings.show_breadcrumbs && product.breadcrumbs.length > 1 ? product.breadcrumbs : [];
  // On phones the way back is the step above alone, on the line over the name: the photo comes first.
  const up = crumbs[crumbs.length - 2];
  const specifications = product.specifications ?? [];
  const sized = product.options.some((option) => /\bsize\b|সাইজ|মাপ/i.test(option.name));
  const questions = (settings.questions ?? []).flatMap(({ question, answer }) => (text(question) && text(answer) ? [{ question: text(question)!, answer: text(answer)! }] : []));
  return (
    <section class="noor-s noor-s-pdp" data-tone="plain" data-space="none">
      <div class="noor-wrap">
        {crumbs.length > 0 ? (
          <nav class="noor-crumbs" aria-label={t(context, { en: "Breadcrumb", bn: "ব্রেডক্রাম্ব" })}>
            <ol>
              {crumbs.map((crumb, index) => index < crumbs.length - 1
                ? <li><a href={crumb.url}>{crumb.title}</a><Icon name="chevron" size={12} /></li>
                : <li><span aria-current="page">{crumb.title}</span></li>)}
            </ol>
          </nav>
        ) : null}
        <div class={cx("noor-pdp", settings.media_side === "end" && "is-flipped")}>
          <div class="noor-pdp-media" data-sticky-column><Photos product={product} context={context} /></div>
          <div class="noor-pdp-buy" data-sticky-column>
            {up || product.brand ? (
              <p class={cx("noor-eyebrow", !product.brand && "is-phone")}>
                {up ? <a class="noor-up" href={up.url}><Icon name="back" size={14} />{up.title}</a> : null}
                {product.brand ? <a href={product.brand.url}>{product.brand.title}</a> : null}
              </p>
            ) : null}
            <h1 class={cx("noor-h1", hand(product.title), product.title.length > LONG_NAME && "is-long")}>{product.title}</h1>
            {/* The buy form opens with the store's rating line, and closes with what the store promises: delivery, payment, return. */}
            <BuyForm title={false} optionsLayout="swatches" />
            <div class="noor-folds">
              <ProductModule name="about_bullets" />
              {settings.show_description && product.descriptionHtml ? (
                <Fold title={t(context, { en: "Description", bn: "বিবরণ" })} open={product.descriptionHtml.length < LONG_DESCRIPTION}><div class="noor-rich">{raw(product.descriptionHtml)}</div></Fold>
              ) : null}
              {specifications.length > 0 ? <Fold title={t(context, { en: "Details", bn: "বিস্তারিত" })}><Specifications rows={specifications} context={context} /></Fold> : null}
              {(product.tabs ?? []).map((tab) => <Fold title={tab.title}><div class="noor-rich">{raw(tab.html)}</div></Fold>)}
              {sized && settings.size_link ? <a class="noor-fold-link" href={settings.size_link}>{t(context, { en: "Find your size", bn: "আপনার সাইজ জেনে নিন" })}<Icon name="arrow" size={20} /></a> : null}
              {questions.length > 0 ? (
                <Fold title={t(context, { en: "Questions", bn: "প্রশ্ন ও উত্তর" })}>
                  <dl class="noor-answers">{questions.map(({ question, answer }) => <div><dt>{question}</dt><dd>{answer}</dd></div>)}</dl>
                </Fold>
              ) : null}
            </div>
          </div>
        </div>
        <div class="noor-pdp-more">
          <ProductModule name="key_attributes" />
          <ProductModule name="content_blocks" />
          {settings.show_reviews ? <div class={cx("noor-reviews", !product.rating && "is-none")}><Reviews /></div> : null}
          <ProductModule name="compare_similar" />
          {settings.show_related ? <Recommendations /> : null}
          <ProductModule name="recently_viewed" />
          <ProductModule name="policies" />
        </div>
      </div>
    </section>
  );
}

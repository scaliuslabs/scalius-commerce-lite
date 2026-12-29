// The product card and the lists of it: one card for the store's own grids
// (the card skin) and for every row and grid Noor draws. A card says what it
// is told: the store hands over the photo, the prices and the link, so in a
// list filtered by a colour it shows that colour and opens the product in it.
import { Price, Slot, formatNumber, quickAdd, t, type ProductCardProps, type StorefrontProductCard } from "@scalius/plugin-sdk/storefront";
import { Icon } from "./icons";
import { ProductPhoto } from "./photo";
import { Rail, cx, ratingLabel, ratingValue, saleBadge, type Context, type SkinSettings } from "./ui";

type CardSettings = SkinSettings<"noor_card">;

interface CardLook extends Partial<CardSettings> {
  /** The photo shows before the first scroll: `high` for one that may be the largest on a phone. */
  eager?: "high" | "normal" | undefined;
  sizes?: string | undefined;
}

/** What the card says where it has no colours: its first key spec ("RAM: ১৬ GB"), else its pack size or condition. */
function cardFact({ keySpecs, cardFacts }: StorefrontProductCard, context: Context): string | null {
  const spec = keySpecs?.[0];
  if (!spec) return cardFacts?.find((fact) => fact.kind !== "delivery")?.text ?? null;
  const number = spec.unit && spec.value.endsWith(spec.unit) ? spec.value.slice(0, -spec.unit.length).trim() : "";
  const value = number && Number.isFinite(Number(number)) ? `${formatNumber(context, Number(number), { maximumFractionDigits: 6 })} ${spec.unit}` : spec.value;
  return `${spec.label}: ${value}`;
}

/** What the card's action says: it adds, or it opens the page to choose options, or just opens the page. */
export function actionWords({ quickAdd: adds, needsOptions }: Pick<StorefrontProductCard, "quickAdd" | "needsOptions">, context: Context): string {
  if (adds) return t(context, { en: "Add to cart", bn: "কার্টে যোগ করুন" });
  return needsOptions ? t(context, { en: "Choose options", bn: "অপশন বাছুন" }) : t(context, { en: "View product", bn: "পণ্যটি দেখুন" });
}

/** The same with the product's name, for those who hear one link at a time. */
function actionLabel({ title, quickAdd: adds, needsOptions }: StorefrontProductCard, context: Context): string {
  if (adds) return t(context, { en: `Add ${title} to cart`, bn: `${title} কার্টে যোগ করুন` });
  return needsOptions
    ? t(context, { en: `Choose options for ${title}`, bn: `${title}: অপশন বাছুন` })
    : t(context, { en: `View ${title}`, bn: `${title} দেখুন` });
}

/** The colours a product comes in, as the merchant set them in Products. */
function Colours({ swatches, context }: { swatches: NonNullable<StorefrontProductCard["swatches"]>; context: Context }) {
  const more = swatches.more > 0 ? formatNumber(context, swatches.more) : null;
  const names = [...swatches.values.map(({ label }) => label), ...(more ? [t(context, { en: `${more} more`, bn: `আরও ${more}টি` })] : [])].join(", ");
  return (
    <span class="noor-card-colours" role="img" aria-label={t(context, { en: `Colours: ${names}`, bn: `রং: ${names}` })}>
      {swatches.values.map(({ swatch }) => <i style={{ "--noor-swatch": swatch }} />)}
      {more ? <span aria-hidden="true">+{more}</span> : null}
    </span>
  );
}

function Card({ product, context, look, slots = false }: { product: StorefrontProductCard; context: Context; look: CardLook; slots?: boolean }) {
  const { eager, sizes } = look;
  const rating = look.show_rating !== false ? product.rating : null;
  const swatches = look.show_colours !== false ? product.swatches : null;
  const action = product.soldOut ? "none" : look.action ?? "icon";
  // One quiet line under the price: the colours, or without them the one fact, then the rating.
  const fact = swatches ? null : cardFact(product, context);
  const act = { ...quickAdd(product), "aria-label": actionLabel(product, context) };
  return (
    <article class={cx("noor-card", product.soldOut && "is-sold-out")}>
      <div class="noor-card-media">
        <a href={product.url} tabindex="-1" aria-hidden="true" class="noor-table">
          <ProductPhoto image={product.image} title={product.title} sizes={sizes} eager={eager} />
          {/* A sold-out product shows its one photo: there is nothing more to look at closely. */}
          {product.image && product.hoverImage && look.show_hover !== false && !product.soldOut
            ? <ProductPhoto image={product.hoverImage} title={product.title} sizes={sizes} second /> : null}
        </a>
        {product.percentOff && !product.soldOut ? saleBadge(context, product.percentOff) : null}
        {slots ? <div class="noor-card-apps"><Slot name="product_card.badges" /></div> : null}
        {/* Only where one press adds it: the photo and the name already lead to the page with the options. */}
        {action === "icon" && product.quickAdd ? <a class="noor-card-add" {...act} title={act["aria-label"]}><Icon name="plus" /></a> : null}
      </div>
      <div class="noor-card-body">
        <h3 class="noor-card-title"><a href={product.url}>{product.title}</a></h3>
        <p class="noor-card-price">
          <Price price={product.price} compareAt={product.soldOut ? null : product.compareAt} from={product.priceVaries} context={context} class="noor-price" />
          {product.soldOut ? <span class="noor-card-note">{t(context, { en: "Sold out", bn: "স্টক শেষ" })}</span> : null}
        </p>
        {swatches || fact || rating ? (
          <p class="noor-card-more">
            {swatches ? <Colours swatches={swatches} context={context} /> : fact ? <span class="noor-card-note">{fact}</span> : null}
            {rating ? (
              <span class="noor-card-rating" role="img" aria-label={ratingLabel(context, rating.average, rating.count)}><span aria-hidden="true"><b>★</b> {ratingValue(context, rating.average)}</span></span>
            ) : null}
          </p>
        ) : null}
        {slots ? <Slot name="product_card.meta" /> : null}
        {action === "button" ? <a class="noor-btn is-outline is-small noor-card-button" {...act}>{actionWords(product, context)}</a> : null}
      </div>
    </article>
  );
}

/** A phone's first row: either photo may be the page's largest. */
const FIRST_ROW = 2;

/** The store's product card, with the slots other apps add their badges and lines to. */
export function CardSkin({ data, settings, context }: ProductCardProps<CardSettings>) {
  const eager = data.aboveFold ? (data.position < FIRST_ROW ? "high" : "normal") : undefined;
  return <Card product={data.product} context={context} look={{ ...settings, eager }} slots />;
}

/** Cards in a grid, or in a scrolling row. `eager`: the list shows before the first scroll. */
export function Products({ products, context, row = false, columns = 4, eager = false, label, look }: {
  products: StorefrontProductCard[];
  context: Context;
  row?: boolean;
  columns?: number;
  eager?: boolean;
  label?: string | null;
  look?: CardLook;
}) {
  const cols = Math.max(2, Math.min(6, Math.round(columns)));
  // High priority for the first two cards that have a photo, normal for the rest of the first row.
  const first = products.slice(0, cols).filter((product) => product.image).slice(0, FIRST_ROW);
  const cards = products.map((product, index) => (
    <li class="noor-products-item" data-slide>
      <Card product={product} context={context} look={{ ...look, eager: eager && index < cols ? (first.includes(product) ? "high" : "normal") : undefined }} />
    </li>
  ));
  return row ? (
    <Rail label={label ?? t(context, { en: "Products", bn: "পণ্য" })} context={context} cols={cols}><ul class="noor-products is-row" data-track tabindex="0">{cards}</ul></Rail>
  ) : <ul class="noor-products is-grid" style={{ "--noor-cols": cols }}>{cards}</ul>;
}

// The product page: the store's gallery beside the name and the store's own
// buy form, which stays in view while the page scrolls; then what the store
// knows about the product, in the order a buyer asks: what it is, what others
// say, what else to look at. The merchant's list decides which of these parts
// draw, Noor where they stand; the store draws each with its own data.
import { BuyForm, Gallery, ProductModule, Recommendations, Reviews, t, type ProductMainProps } from "@scalius/plugin-sdk/storefront";
import { Icon } from "./icons";
import { cx, hand, type SkinSettings } from "./ui";

export function ProductPage({ settings, data, context }: ProductMainProps<SkinSettings<"noor_product">>) {
  const { product } = data;
  const crumbs = product.breadcrumbs;
  return (
    <section class="noor-s noor-s-pdp" data-tone="plain" data-space="s">
      <div class="noor-wrap">
        {settings.show_breadcrumbs && crumbs.length > 1 ? (
          <nav class="noor-crumbs" aria-label={t(context, { en: "Breadcrumb", bn: "ব্রেডক্রাম্ব" })}>
            <ol>
              {crumbs.map((crumb, index) => index < crumbs.length - 1
                ? <li><a href={crumb.url}>{crumb.title}</a><Icon name="chevron" size={12} /></li>
                : <li><span aria-current="page">{crumb.title}</span></li>)}
            </ol>
          </nav>
        ) : null}
        <div class={cx("noor-pdp", settings.media_side === "end" && "is-flipped")}>
          <div class="noor-pdp-media"><Gallery /></div>
          <div class="noor-pdp-buy" data-sticky-column>
            {product.brand ? <p class="noor-eyebrow"><a href={product.brand.url}>{product.brand.title}</a></p> : null}
            <h1 class={cx("noor-h1", hand(product.title))}>{product.title}</h1>
            {/* The buy form opens with the store's rating line: one linked summary, not two. */}
            <BuyForm title={false} />
          </div>
        </div>
        <div class="noor-pdp-more">
          {settings.show_description ? <ProductModule name="description" /> : null}
          <ProductModule name="about_bullets" />
          <ProductModule name="key_attributes" />
          <ProductModule name="spec_table" />
          <ProductModule name="content_blocks" />
          {settings.show_reviews ? <Reviews /> : null}
          <ProductModule name="compare_similar" />
          {settings.show_related ? <Recommendations /> : null}
          <ProductModule name="recently_viewed" />
          <ProductModule name="policies" />
        </div>
      </div>
    </section>
  );
}

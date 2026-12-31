// The cart drawer's suggestions ("You might also like", the drawer part
// `recommendations`): loaded with the open drawer once it holds items, never
// with the first add to cart, whose script budget it would spend on a rail
// that is fetched 400ms later anyway.
import React, { useEffect, useRef, useState } from "react";
import type { ProductRecommendations } from "@/lib/api/types";
import { formatMoney } from "@/lib/currency";
import { priceCopy as storefrontPriceCopy } from "@/lib/price-copy";
import { pagePath } from "@/lib/presence-url";
import { productImageSources } from "@/lib/product-media";
import { fetchRecommendationsFromBrowser, RAIL_WORDS, recommendationQuery, recommendationTitle } from "@/lib/recommendations";
import type { ImageSlot } from "@/lib/responsive-image";
import { pageLanguage } from "@/lib/store-time-zone";
import { startRails } from "@/scripts/rail";
import { mediaGroundOf } from "@scalius/shared/media-variants";

const CART_RECOMMENDATION_LIMIT = 4;
const CART_RECOMMENDATION_IMAGE: ImageSlot = { width: 160, sizes: "98px", maxWidth: 320 };
const cartRecommendationCache = new Map<string, ProductRecommendations | null>();

/**
 * Fetched once per cart contents, 400ms after the drawer opens with these
 * products in it. Products already in the cart are never suggested.
 */
function useCartRecommendations(productIds: readonly string[]) {
  const key = recommendationQuery([...productIds], CART_RECOMMENDATION_LIMIT);
  const [result, setResult] = useState<ProductRecommendations | null>(null);
  useEffect(() => {
    if (productIds.length === 0) return;
    if (cartRecommendationCache.has(key)) {
      setResult(cartRecommendationCache.get(key) ?? null);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void fetchRecommendationsFromBrowser([...productIds], CART_RECOMMENDATION_LIMIT, controller.signal)
        .then((recommendations) => {
          if (controller.signal.aborted) return;
          cartRecommendationCache.set(key, recommendations);
          setResult(recommendations);
        });
    }, 400);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
    // `key` encodes the product ids.
  }, [key]);
  if (!result || productIds.length === 0) return null;
  const inCart = new Set(productIds);
  const products = result.products.filter((product) => !inCart.has(product.id));
  return products.length > 0 ? { reason: result.reason, products } : null;
}

export default function DrawerRecommendations({ productIds }: { productIds: readonly string[] }) {
  const recommendations = useCartRecommendations(productIds);
  const section = useRef<HTMLElement>(null);
  const shown = recommendations !== null;
  useEffect(() => { if (section.current) startRails(section.current); }, [shown]);
  if (!recommendations) return null;
  const priceCopy = storefrontPriceCopy(pageLanguage());
  const title = recommendationTitle(recommendations.reason);
  const words = RAIL_WORDS[pageLanguage().startsWith("bn") ? "bn" : "en"];
  return (
    <section ref={section} aria-labelledby="cart-recommendations-title" className="comes-softly" data-part="drawer-recommendations">
      <div className="pt-pair">
        <h3 id="cart-recommendations-title" className="mb-pair text-sm font-semibold text-foreground">
          {title}
        </h3>
        {/* Three and a part of the fourth, on every width: one sees that more follows. The padding gives the focus outline room. */}
        <div className="rail" data-rail="inside">
          <ul data-h-rail className="-mx-tie flex gap-pair overflow-x-auto overflow-y-hidden overscroll-x-contain px-tie py-tie [scrollbar-width:none]">
            {recommendations.products.map((product) => {
              const { src, srcset, sizes } = productImageSources(product.imageUrl, CART_RECOMMENDATION_IMAGE);
              return (
                <li key={product.id} className="w-[29%] shrink-0">
                  <a
                    href={pagePath(`/products/${encodeURIComponent(product.slug)}`)}
                    className="flex h-full flex-col rounded-card border border-border bg-background p-tie transition-colors hover:border-foreground/30"
                  >
                    <span data-ground={mediaGroundOf(product.imageUrl) ?? undefined} className="photo-table block aspect-square w-full overflow-hidden rounded-control">
                      <img
                        src={src}
                        srcSet={srcset}
                        sizes={sizes}
                        alt={product.imageAlt || product.name}
                        width={100}
                        height={100}
                        loading="lazy"
                        decoding="async"
                        className="photo"
                      />
                    </span>
                    <span className="line-clamp-2 pt-tie text-sm font-normal text-foreground">
                      {product.name}
                    </span>
                    <span className="mt-auto pt-0.5 text-sm font-semibold tabular-nums text-foreground">
                      {product.priceVaries
                        ? priceCopy.from(formatMoney(product.discountedPrice))
                        : formatMoney(product.discountedPrice)}
                    </span>
                  </a>
                </li>
              );
            })}
          </ul>
          <button type="button" className="rail-arrow" data-way="previous" aria-label={words.previous(title)} hidden><svg viewBox="0 0 24 24" aria-hidden="true" data-dir-icon><path d="m15 5-7 7 7 7" /></svg></button>
          <button type="button" className="rail-arrow" data-way="next" aria-label={words.next(title)} hidden><svg viewBox="0 0 24 24" aria-hidden="true" data-dir-icon><path d="m9 5 7 7-7 7" /></svg></button>
        </div>
      </div>
    </section>
  );
}

// The light table: every product photo of the shop lies whole, never cut, in
// one frame on one ground, so photos from many hands look like one shoot. The
// frame is the theme's "Product photo shape": by itself the shape most of the
// page's photos have, so most fill it. The ground takes a white background
// away (styles/card.css). Put a ProductPhoto in an element of class `noor-table`.
import { Image, type StorefrontImage } from "@scalius/plugin-sdk/storefront";
import { cx, hand } from "./ui";

/** How wide a card's photo stands: a phone's half, a tablet's third, a quarter of the container. */
const CARD_SIZES = "(min-width: 1280px) 300px, (min-width: 768px) 30vw, 48vw";

/**
 * A product's photo, or its plate: the name in the display face, as a book
 * without a cover. Decorative: the name stands beside it as text.
 */
export function ProductPhoto({ image, title, sizes = CARD_SIZES, eager, second = false }: {
  image: StorefrontImage | null | undefined;
  title: string;
  sizes?: string | undefined;
  /** It shows before the first scroll: `high` for one that may be the largest on a phone. */
  eager?: "high" | "normal" | undefined;
  /** The photo shown while a pointer rests on the card. */
  second?: boolean;
}) {
  if (!image) return <span class={cx("noor-plate", hand(title))}><span>{title}</span></span>;
  return (
    <Image image={image} sizes={sizes} loading={eager ? "eager" : "lazy"} fetchpriority={eager === "normal" ? "auto" : undefined} alt=""
      class={cx("noor-photo", second && "is-second")} />
  );
}

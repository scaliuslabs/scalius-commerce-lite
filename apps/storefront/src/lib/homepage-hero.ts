import {
  HERO_SLIDE_PRESENTATION,
  type HeroSlide,
  type HeroSlidePrice,
  type HeroSlideViewport,
} from "@scalius/shared/hero-slider";
import type { StorefrontHeroSlide, StorefrontSectionOf } from "@scalius/shared/storefront-theme";
import type { HomepageMediaAsset } from "./api/storefront";
import { mediaImageSrcSet, mediaImageUrl } from "./media-url";
import { capSizesDensity, coverSizes } from "@scalius/shared/responsive-sizes";

/**
 * Rendered banner width per viewport: a strip inside the page's margins, the
 * page container (up to 90rem) minus its gutters (16, 24 and 32px). Phones get the
 * phone banner below md (48rem), everything wider the desktop banner.
 */
const HERO_IMAGE_SIZES: Record<HeroSlideViewport, string> = {
  mobile: "calc(100vw - 2rem)",
  desktop: "(min-width: 100rem) 86rem, (min-width: 80rem) calc(90vw - 4rem), (min-width: 64rem) calc(100vw - 4rem), calc(100vw - 3rem)",
};

const HERO_VIEWPORT_MEDIA: Record<HeroSlideViewport, string> = {
  mobile: "(max-width: 767px)",
  desktop: "(min-width: 768px)",
};

export interface HeroImageCandidate {
  /** Fallback single URL (the rendition at the authored slide width). */
  src: string;
  /** Every pre-generated rendition; undefined for images without renditions. */
  srcset?: string;
  sizes: string;
  media: string;
}

/**
 * One source of truth for a banner's `<source>` and its LCP preload
 * (`imagesrcset`/`imagesizes`), so the browser picks the same candidate for
 * both and never downloads the banner twice.
 */
export function heroImageCandidate(
  image: Pick<HeroSlide, "url" | "width" | "height">,
  viewport: HeroSlideViewport,
  layout: HeroFrame = "strip",
): HeroImageCandidate {
  return {
    src: mediaImageUrl(image.url, HERO_SLIDE_PRESENTATION[viewport].width),
    srcset: mediaImageSrcSet(image.url),
    // The banner is the home LCP: DPR 3 phones fetch about 2x pixels, and a photo cropped to a tall frame at most half as much again.
    sizes: capSizesDensity(coverSizes(heroImageSizes(layout, viewport), HERO_FRAME_RATIO[layout][viewport], image, viewport === "mobile" ? 1.5 : 2)),
    media: HERO_VIEWPORT_MEDIA[viewport],
  };
}

export type StorefrontHeroLayout = StorefrontSectionOf<"hero">["settings"]["layout"];

/** A layout's photo, or one of the two small ones `beside` a trio's first. */
type HeroFrame = StorefrontHeroLayout | "beside";

/** Each frame, width / height, at its tallest (Banner.astro). */
const HERO_FRAME_RATIO: Record<HeroFrame, Record<HeroSlideViewport, number>> = {
  strip: { desktop: 4.6, mobile: 2.5 },
  cover: { desktop: 1.8, mobile: 0.6 },
  inset: { desktop: 2, mobile: 0.7 },
  half: { desktop: 1.2, mobile: 5 / 4 },
  trio: { desktop: 2, mobile: 1.6 },
  beside: { desktop: 2.1, mobile: 1.3 },
};

/** The banner's rendered width: inside the page's margins, from edge to edge, half of the window beside its words, or two thirds of the page beside two small ones. */
function heroImageSizes(layout: HeroFrame, viewport: HeroSlideViewport): string {
  if (layout === "cover" || (layout === "half" && viewport === "mobile")) return "100vw";
  if (layout === "beside") return viewport === "mobile" ? "calc(50vw - 1.25rem)" : "min(33vw, 29rem)";
  return layout === "half" ? "50vw" : layout === "trio" && viewport === "desktop" ? "min(66vw, 58rem)" : HERO_IMAGE_SIZES[viewport];
}

/**
 * The first banner of each viewport, as the hero paints it: the LCP
 * preload offers exactly these candidates, so the browser never fetches a
 * second file for the same slot.
 */
export function heroLeadCandidates(hero: ResolvedHomepageHero, layout: StorefrontHeroLayout): HeroImageCandidate[] {
  return [
    hero.mobile[0] ? heroImageCandidate(hero.mobile[0], "mobile", layout) : null,
    hero.desktop[0] ? heroImageCandidate(hero.desktop[0], "desktop", layout) : null,
  ].filter((candidate): candidate is HeroImageCandidate => Boolean(candidate?.src));
}

export interface ResolvedHomepageHero {
  desktop: HeroSlide[];
  mobile: HeroSlide[];
}

/**
 * A hero section's slides as each viewport draws them, from the section's
 * own slides and the homepage media: computers show each slide's image;
 * phones its phone image when that resolves (else the same image, cropped
 * around the phone focal point, else the slide's own). A slide whose image
 * did not resolve (deleted, not ready) is left out on both.
 */
/** A slide's product as the hero draws it: its name and page for the slide's own blanks, and its price. */
export interface HeroSlideProduct {
  name: string;
  href: string;
  price: HeroSlidePrice;
}

export function resolveHomepageHero(
  slides: readonly StorefrontHeroSlide[],
  media: (id: string) => HomepageMediaAsset | null,
  /** A named product, while it is public (else the slide draws without it). */
  product: (id: string) => HeroSlideProduct | null = () => null,
): ResolvedHomepageHero {
  const desktop: HeroSlide[] = [];
  const mobile: HeroSlide[] = [];
  slides.forEach((slide, index) => {
    const image = media(slide.image);
    if (!image) return;
    const phoneImage = slide.phoneImage ? media(slide.phoneImage) : null;
    // A named product fills the slide's blank heading and link, and adds its price.
    const named = slide.product ? product(slide.product) : null;
    const heading = slide.heading || named?.name;
    const shared = {
      title: slide.alt,
      // Small words with no heading under them are the heading (`storefrontSectionHeaded`, a slide's own).
      heading: heading || slide.eyebrow || "",
      ...(heading && slide.eyebrow ? { eyebrow: slide.eyebrow } : {}),
      supportingText: slide.text ?? "",
      buttonLabel: slide.buttonLabel ?? "",
      link: slide.link || named?.href || "",
      ...(named ? { price: named.price } : {}),
    };
    desktop.push({ id: `${index}-${image.id}`, url: image.url, width: image.width, height: image.height, ...shared, focalPoint: slide.focalPoint });
    mobile.push({
      id: `${index}-${(phoneImage ?? image).id}`,
      url: (phoneImage ?? image).url,
      width: (phoneImage ?? image).width,
      height: (phoneImage ?? image).height,
      ...shared,
      focalPoint: slide.phoneFocalPoint ?? slide.focalPoint,
    });
  });
  return { desktop, mobile };
}

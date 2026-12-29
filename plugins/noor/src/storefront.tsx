// The app's storefront module: the skins it gives two of the store's own
// sections, and the eight sections of its own, by the ids its manifest
// declares.

import { defineStorefront } from "@scalius/plugin-sdk/storefront";
import { LookSkin, StorySkin } from "./components/skins";
import { FeaturedProduct } from "./components/sections/commerce";
import { Gallery, Marquee, Testimonials, VideoFeature } from "./components/sections/content";
import { LandingFeatures, LandingHero, LandingOrder } from "./components/sections/landing";

export default defineStorefront({
  sections: {
    marquee: Marquee,
    featured_product: FeaturedProduct,
    testimonials: Testimonials,
    video: VideoFeature,
    gallery: Gallery,
    landing_hero: LandingHero,
    landing_features: LandingFeatures,
    landing_order: LandingOrder,
  },
  skins: { noor_look: LookSkin, noor_story: StorySkin },
});

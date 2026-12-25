// Noor's own sections: the ones the store has no equivalent of. Each `type`
// is a key of `sections` in storefront.tsx, where its component is named.
import { buttonFields, heading, heroHeight, icon, phoneForOrders, photoSide, points, POSITIONS, scrim, secondsPerSlide, smallHeading, spacing, text, tone } from "./fields";
import { COMMON, DEFAULTS, HELP, PARTS } from "./words";

const { slideshow, marquee, featured, testimonials, video, gallery, landingHero, landingFeatures, landingOrder } = PARTS;

export const sections = [
  {
    type: "slideshow", name: slideshow.name, description: slideshow.description,
    settings: [
      {
        key: "slides", label: slideshow.slides, type: "list", itemLabel: slideshow.slide, min: 1, max: 6,
        fields: [
          { key: "image", label: COMMON.image, type: "image", required: true },
          { key: "phone_image", label: slideshow.phoneImage, type: "image" },
          smallHeading,
          heading,
          { key: "text", label: COMMON.text, type: "textarea", maxLength: 240 },
          { key: "label", label: COMMON.buttonText, type: "text", maxLength: 40 },
          { key: "link", label: COMMON.buttonLink, type: "link" },
          { key: "position", label: COMMON.wordsPosition, type: "select", default: "start", options: POSITIONS },
        ],
      },
      { key: "autoplay", label: slideshow.autoplay, type: "boolean", default: true },
      secondsPerSlide, heroHeight, scrim,
    ],
  },
  {
    type: "marquee", name: marquee.name, description: marquee.description,
    settings: [
      { key: "items", label: marquee.words, type: "list", itemLabel: COMMON.item, max: 10, fields: [{ key: "text", label: COMMON.text, type: "text", required: true, maxLength: 60 }] },
      { key: "speed", label: marquee.speed, type: "select", default: "normal", options: [{ value: "slow", label: marquee.slow }, { value: "normal", label: marquee.normal }, { value: "fast", label: marquee.fast }] },
      { key: "style", label: COMMON.style, type: "select", default: "solid", options: [{ value: "solid", label: marquee.solid }, { value: "plain", label: marquee.plain }, { value: "outline", label: marquee.outline }] },
      { key: "separator", label: marquee.separator, type: "select", default: "star", options: [{ value: "star", label: "✦" }, { value: "dot", label: "•" }, { value: "slash", label: "/" }] },
    ],
  },
  {
    type: "featured_product", name: featured.name, description: featured.description,
    settings: [
      // Not required: the template places this section before the store has chosen a product, and it must still save.
      { key: "product", label: COMMON.product, type: "product", help: HELP.shownWithProduct },
      { ...smallHeading, default: DEFAULTS.featured },
      { ...heading, help: HELP.productName },
      text,
      { key: "image", label: COMMON.image, type: "image", help: HELP.productPhotos },
      points,
      { key: "button", label: COMMON.buttonText, type: "text", maxLength: 40 },
      photoSide, tone("soft"), spacing("m"),
    ],
  },
  {
    type: "testimonials", name: testimonials.name, description: testimonials.description,
    settings: [
      { ...smallHeading, default: DEFAULTS.reviewsEyebrow },
      { ...heading, default: DEFAULTS.reviews },
      { key: "summary", label: testimonials.summary, type: "text", maxLength: 60, help: HELP.summary },
      {
        key: "items", label: testimonials.name, type: "list", itemLabel: testimonials.review, max: 12,
        fields: [
          { key: "quote", label: testimonials.quote, type: "textarea", maxLength: 400 },
          { key: "name", label: COMMON.name, type: "text", required: true, maxLength: 60 },
          { key: "detail", label: testimonials.detail, type: "text", maxLength: 60, help: HELP.reviewDetail },
          { key: "rating", label: testimonials.stars, type: "number", min: 1, max: 5, integer: true },
          { key: "photo", label: COMMON.photo, type: "image", help: HELP.reviewPhoto },
        ],
      },
      { key: "style", label: COMMON.layout, type: "select", default: "row", options: [{ value: "row", label: COMMON.row }, { value: "grid", label: COMMON.grid }] },
      tone("plain"), spacing("m"),
    ],
  },
  {
    type: "video", name: video.name, description: video.description,
    settings: [
      smallHeading, heading, text,
      { key: "video_url", label: video.url, type: "url" },
      { key: "poster", label: video.poster, type: "image" },
      { key: "autoplay", label: video.autoplay, type: "boolean", default: false },
      { key: "layout", label: COMMON.layout, type: "select", default: "wide", options: [{ value: "wide", label: video.wide }, { value: "split", label: video.split }] },
      ...buttonFields, tone("plain"), spacing("m"),
    ],
  },
  {
    type: "gallery", name: gallery.name, description: gallery.description,
    settings: [
      smallHeading,
      { ...heading, default: DEFAULTS.gallery },
      { key: "handle", label: COMMON.linkText, type: "text", maxLength: 40 },
      { key: "link", label: COMMON.link, type: "url" },
      {
        key: "images", label: COMMON.photos, type: "list", itemLabel: COMMON.photo, max: 12,
        fields: [{ key: "image", label: COMMON.image, type: "image", required: true }, { key: "link", label: COMMON.link, type: "link" }],
      },
      tone("plain"), spacing("m"),
    ],
  },

  // The landing kit: a campaign page for one product is these three, in any order, with any other section between.
  {
    type: "landing_hero", name: landingHero.name, description: landingHero.description,
    settings: [
      { key: "product", label: COMMON.product, type: "product", required: true },
      { key: "badge", label: landingHero.badge, type: "text", maxLength: 40 },
      { ...heading, maxLength: 140, help: HELP.productName },
      text,
      { key: "photos", label: COMMON.photos, type: "list", itemLabel: COMMON.photo, max: 6, fields: [{ key: "image", label: COMMON.image, type: "image", required: true }], help: HELP.photosFirst },
      points,
      { key: "ends_at", label: landingHero.endsAt, type: "text", maxLength: 16, help: HELP.endsAt },
      { key: "urgency", label: landingHero.urgency, type: "text", maxLength: 80, help: HELP.urgency },
      { key: "cta_label", label: COMMON.orderButtonText, type: "text", maxLength: 40 },
      { ...phoneForOrders, help: HELP.callButton },
      { key: "whatsapp", label: landingHero.whatsapp, type: "text", maxLength: 20, help: HELP.whatsapp },
      photoSide, tone("plain"),
    ],
  },
  {
    type: "landing_features", name: landingFeatures.name, description: landingFeatures.description,
    settings: [
      smallHeading,
      { ...heading, default: DEFAULTS.features },
      text,
      {
        key: "items", label: COMMON.items, type: "list", itemLabel: COMMON.item, max: 8,
        fields: [
          icon("check"),
          { key: "image", label: COMMON.image, type: "image", help: HELP.iconOrPhoto },
          { key: "title", label: COMMON.title, type: "text", required: true, maxLength: 80 },
          { key: "text", label: COMMON.text, type: "textarea", maxLength: 400 },
        ],
      },
      { key: "style", label: COMMON.style, type: "select", default: "cards", options: [{ value: "cards", label: COMMON.cards }, { value: "rows", label: landingFeatures.rows }, { value: "steps", label: landingFeatures.steps }] },
      { key: "cta_label", label: COMMON.orderButtonText, type: "text", maxLength: 40, help: HELP.noButton },
      tone("plain"), spacing("m"),
    ],
  },
  {
    type: "landing_order", name: landingOrder.name, description: landingOrder.description,
    settings: [
      { key: "product", label: COMMON.product, type: "product", required: true },
      smallHeading, heading, text,
      { key: "submit_label", label: landingOrder.submit, type: "text", maxLength: 40 },
      { key: "max_quantity", label: landingOrder.maxQuantity, type: "number", default: 5, min: 1, max: 10, integer: true },
      {
        key: "assurances", label: landingOrder.assurances, type: "list", itemLabel: landingOrder.assurance, max: 4,
        fields: [icon("truck"), { key: "text", label: COMMON.text, type: "text", required: true, maxLength: 80 }],
      },
      phoneForOrders,
      { key: "sticky_bar", label: landingOrder.stickyBar, type: "boolean", default: true },
      { key: "bar_label", label: landingOrder.barLabel, type: "text", maxLength: 30 },
      tone("soft"),
    ],
  },
] as const;

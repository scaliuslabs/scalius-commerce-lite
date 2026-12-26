// Noor's skins: its look for units and sections the store owns. A skin gets
// the unit's data from the store (its products, slides, questions) and adds
// a setting only for what the store has no field for. Each `id` is a key of
// `skins` in storefront.tsx.
import { bannerTone, buttonFields, heading, heroHeight, linkFields, photoSide, points, POSITIONS, productFields, scrim, secondsPerSlide, smallHeading, spacing, text, tone } from "./fields";
import { COMMON, DEFAULTS, HELP, PARTS } from "./words";

const { header, footer, card, product, hero, products, tiles, look, sale, promises, story, textBlock, specifications, faq, signup } = PARTS;

const columns = { key: "columns", label: products.columns, type: "number", default: 4, min: 2, max: 6, integer: true } as const;
const tileFields = [
  smallHeading, ...linkFields,
  { key: "layout", label: COMMON.layout, type: "select", default: "mosaic", options: [{ value: "mosaic", label: tiles.mosaic }, { value: "row", label: tiles.row }, { value: "circles", label: tiles.circles }] },
  tone("plain"), spacing("m"),
] as const;
const textLook = [
  ...buttonFields,
  { key: "align", label: COMMON.align, type: "select", default: "center", options: [{ value: "start", label: COMMON.left }, { value: "center", label: COMMON.centre }] },
  { key: "size", label: story.headingSize, type: "select", default: "m", options: [{ value: "m", label: COMMON.medium }, { value: "l", label: COMMON.large }] },
  tone("plain"), spacing("m"),
] as const;

export const skins = [
  {
    id: "noor_header", target: "header", name: header.name, description: header.description, buyerPages: true,
    settings: [
      { key: "layout", label: header.logo, type: "select", default: "center", options: [{ value: "center", label: header.logoCentre }, { value: "start", label: header.logoFirst }] },
      { key: "menu_style", label: header.menus, type: "select", default: "mega", options: [{ value: "mega", label: header.mega }, { value: "simple", label: header.simple }] },
      { key: "sticky", label: header.sticky, type: "boolean", default: true },
      { key: "transparent_home", label: header.overHero, type: "boolean", default: false, help: HELP.overHero },
      { key: "show_search", label: header.search, type: "boolean", default: true },
      { key: "show_account", label: header.account, type: "boolean", default: true },
      {
        key: "announcements", label: header.announcements, type: "list", itemLabel: header.announcement, max: 5, help: HELP.announcements,
        fields: [{ key: "text", label: COMMON.text, type: "text", required: true, maxLength: 120 }, { key: "link", label: COMMON.link, type: "link" }],
      },
      { key: "landing_header", label: header.onLanding, type: "select", default: "campaign", options: [{ value: "campaign", label: header.campaign }, { value: "full", label: header.full }] },
      { key: "landing_label", label: header.landingLabel, type: "text", maxLength: 30 },
    ],
  },
  {
    id: "noor_footer", target: "footer", name: footer.name, description: footer.description, buyerPages: true,
    settings: [
      { key: "newsletter_heading", label: footer.signupHeading, type: "text", default: DEFAULTS.stayInTouch, maxLength: 80 },
      { key: "newsletter_text", label: footer.signupText, type: "text", maxLength: 160 },
      { key: "newsletter_button", label: footer.signupButton, type: "text", default: DEFAULTS.joinList, maxLength: 40 },
      { key: "tagline", label: footer.tagline, type: "text", maxLength: 160 },
      { key: "payments", label: footer.payments, type: "list", itemLabel: footer.payment, max: 8, fields: [{ key: "name", label: COMMON.name, type: "text", required: true, maxLength: 24 }] },
      { key: "tone", label: COMMON.colours, type: "select", default: "soft", options: [{ value: "soft", label: COMMON.soft }, { value: "ink", label: COMMON.dark }, { value: "plain", label: COMMON.page }] },
      { key: "landing_footer", label: header.onLanding, type: "select", default: "campaign", options: [{ value: "campaign", label: footer.campaign }, { value: "full", label: footer.full }] },
    ],
  },
  {
    id: "noor_card", target: "product_card", name: card.name, description: card.description,
    settings: [
      { key: "action", label: card.action, type: "select", default: "icon", options: [{ value: "icon", label: card.round }, { value: "button", label: card.button }, { value: "none", label: COMMON.none }] },
      { key: "show_rating", label: card.rating, type: "boolean", default: true },
      { key: "show_colours", label: card.colours, type: "boolean", default: true },
      { key: "show_hover", label: card.hover, type: "boolean", default: true },
    ],
  },
  {
    id: "noor_product", target: "product_main", name: product.name, description: product.description,
    settings: [
      { ...photoSide, key: "media_side" },
      { key: "show_breadcrumbs", label: product.breadcrumbs, type: "boolean", default: true },
      { key: "show_description", label: product.details, type: "boolean", default: true },
      { key: "show_reviews", label: product.reviews, type: "boolean", default: true },
      { key: "show_related", label: product.related, type: "boolean", default: true },
      { key: "size_link", label: product.sizeLink, type: "link", help: product.sizeHelp },
      {
        key: "questions", label: product.questions, type: "list", itemLabel: product.question, max: 8,
        fields: [
          { key: "question", label: product.question, type: "text", required: true, maxLength: 160 },
          { key: "answer", label: product.answer, type: "textarea", required: true, maxLength: 600 },
        ],
      },
    ],
  },
  {
    id: "noor_hero", target: "section:hero", name: hero.name, description: hero.description,
    settings: [
      smallHeading,
      { key: "secondary_label", label: hero.secondLabel, type: "text", maxLength: 40 },
      { key: "secondary_link", label: hero.secondLink, type: "link" },
      { key: "layout", label: COMMON.layout, type: "select", default: "overlay", options: [{ value: "overlay", label: hero.overlay }, { value: "split", label: hero.split }] },
      { key: "position", label: COMMON.wordsPosition, type: "select", default: "start", options: POSITIONS, help: HELP.splitPosition },
      heroHeight, scrim,
      { key: "autoplay", label: hero.autoplay, type: "boolean", default: true },
      secondsPerSlide, tone("soft"),
    ],
  },
  {
    id: "noor_products_tabs", target: "section:product_tabs", name: products.tabs, description: products.tabsDescription,
    settings: [
      ...productFields,
      { key: "layout", label: COMMON.layout, type: "select", default: "grid", options: [{ value: "grid", label: COMMON.grid }, { value: "row", label: COMMON.row }] },
      columns, tone("plain"), spacing("m"),
    ],
  },
  { id: "noor_products_grid", target: "section:product_grid", name: products.grid, description: products.gridDescription, settings: [...productFields, tone("plain"), spacing("m")] },
  { id: "noor_products_rail", target: "section:product_rail", name: products.rail, description: products.railDescription, settings: [...productFields, columns, tone("plain"), spacing("m")] },
  { id: "noor_tiles_categories", target: "section:category_tiles", name: tiles.categories, description: tiles.categoriesDescription, settings: tileFields },
  { id: "noor_tiles_cards", target: "section:shop_by", name: tiles.cards, description: tiles.cardsDescription, settings: tileFields },
  {
    id: "noor_promo_tiles", target: "section:banner_mosaic", name: tiles.promos, description: tiles.promosDescription,
    settings: [
      { key: "height", label: COMMON.height, type: "select", default: "m", options: [{ value: "s", label: COMMON.small }, { value: "m", label: COMMON.medium }, { value: "l", label: COMMON.large }] },
      tone("plain"), spacing("m"),
    ],
  },
  {
    id: "noor_look", target: "section:lookbook", name: look.name, description: look.description,
    settings: [
      { ...smallHeading, default: DEFAULTS.look },
      text,
      {
        key: "hotspots", label: COMMON.points, type: "list", itemLabel: COMMON.point, max: 6,
        fields: [
          { key: "x", label: look.across, type: "number", default: 50, min: 0, max: 100 },
          { key: "y", label: look.down, type: "number", default: 50, min: 0, max: 100 },
          { key: "title", label: COMMON.title, type: "text", required: true, maxLength: 60 },
          { key: "text", label: COMMON.text, type: "text", maxLength: 120 },
          { key: "link", label: COMMON.link, type: "link" },
        ],
      },
      photoSide, tone("plain"), spacing("m"),
    ],
  },
  {
    id: "noor_sale", target: "section:deal_block", name: sale.name, description: sale.description,
    settings: [
      smallHeading, text,
      { key: "label", label: COMMON.buttonText, type: "text", default: DEFAULTS.viewProducts, maxLength: 40 },
      { key: "link", label: COMMON.buttonLink, type: "link", help: HELP.saleListing },
      bannerTone("ink"), spacing("m"),
    ],
  },
  {
    id: "noor_promises", target: "section:usp_strip", name: promises.name, description: promises.description,
    settings: [
      smallHeading, heading,
      { key: "style", label: COMMON.style, type: "select", default: "strip", options: [{ value: "strip", label: promises.strip }, { value: "cards", label: COMMON.cards }, { value: "centered", label: promises.centred }] },
      tone("plain"), spacing("s"),
    ],
  },
  {
    id: "noor_story", target: "section:editorial", name: story.name, description: story.description,
    settings: [
      smallHeading, points,
      {
        key: "stats", label: story.numbers, type: "list", itemLabel: story.number, max: 4,
        fields: [{ key: "value", label: story.number, type: "text", required: true, maxLength: 12 }, { key: "label", label: story.label, type: "text", required: true, maxLength: 40 }],
      },
      ...textLook,
    ],
  },
  { id: "noor_text", target: "section:seo_text", name: textBlock.name, description: textBlock.description, settings: [smallHeading, ...textLook] },
  { id: "noor_specifications", target: "section:specifications", name: specifications.name, description: specifications.description, settings: [tone("plain"), spacing("m")] },
  {
    id: "noor_faq", target: "section:faq", name: faq.name, description: faq.description,
    settings: [
      { ...smallHeading, default: DEFAULTS.help },
      text,
      { key: "contact_label", label: faq.contactLabel, type: "text", maxLength: 40 },
      { key: "contact_link", label: faq.contactLink, type: "link" },
      { key: "structured_data", label: faq.structured, type: "boolean", default: true },
      tone("plain"), spacing("m"),
    ],
  },
  {
    id: "noor_signup", target: "section:newsletter", name: signup.name, description: signup.description,
    settings: [
      smallHeading,
      { key: "button", label: COMMON.buttonText, type: "text", default: DEFAULTS.joinList, maxLength: 40, help: HELP.signupButton },
      { key: "link", label: COMMON.buttonLink, type: "link", default: "/newsletter" },
      bannerTone("soft"), spacing("m"),
    ],
  },
] as const;

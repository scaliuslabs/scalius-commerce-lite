// The theme template reference (packages/plugin-sdk/docs/theme-template.md):
// every key of a template's `tokens` and `blocks`, its values and the default
// theme's value from the store's own schema. Only the words that say what a
// key changes are written here; a key without them, or words without a key,
// fails the render. Beside it the private pages' reference
// (docs/private-pages-reference.md). `node scripts/plugin-contract.mjs` writes both.

import { cell } from "./plugin-reference.mjs";

const code = (text) => `\`${text}\``;

const COLOURS = {
  background: "The page", foreground: "Text on the page",
  card: "Product cards and panels", "card-foreground": "Text on them",
  popover: "Menus, dialogs and drawers", "popover-foreground": "Text on them",
  primary: "Buttons and links", "primary-foreground": "Text on buttons",
  secondary: "Quiet buttons and bands", "secondary-foreground": "Text on them",
  muted: "Tinted areas", "muted-foreground": "Helper text",
  accent: "Search and highlights", "accent-foreground": "Text on highlights",
  destructive: "Errors, and a reduced price on a card", "destructive-foreground": "Text on it",
  border: "Lines", input: "The edge of a field",
};

/** What each token changes. */
const TOKENS = {
  colorScheme: "Which colours buyers see: these, the dark ones, or what their device asks for",
  colorSchemeToggle: "A switch between light and dark in the header",
  typography: "The heading and text fonts, with a Bangla font for each",
  typeScale: "The size of titles",
  headingCase: "Headings as written, or in capitals",
  density: "Card width, gaps, control height and space between sections",
  radius: "Corners: a field, a card and a sheet, from one choice",
  buttonShape: "Buttons with a field's corners, or round",
  surface: "Cards without an edge, or with a line",
  imageRatio: "The frame of a product photo on cards; `auto` takes the shape most photos of the page have",
  imageFit: "A photo shown whole, or cropped to fill its shape",
  headerTone: "The colours of the store's header",
};

/**
 * The blocks by the page part they belong to: a key, what it changes, and
 * `true` for one that still counts when
 * your skin draws that part; every other key is then unused. `skinned` false:
 * no skin draws it.
 */
const PARTS = [
  {
    title: "Header",
    intro: "The store's own header. With a header skin only the keys marked below still count.",
    keys: {
      "topBar.variant": ["The bar above the header; with a skin, `none` leaves `data.announcement` empty", true],
      "topBar.settings.text": ["The announcement", true],
      "topBar.settings.link": ["Where a press on it goes", true],
      "header.variant": ["The header's layout"],
      "header.settings.search": ["Search as an icon, a field, or a field with a department"],
      "header.settings.rowTone": ["The page's colours, or those of `headerTone`"],
      "header.settings.cartTotal": ["The cart's amount beside its icon"],
      "navigation.source": ["The links of the menu: the merchant's menu, the categories, or both", true],
      "navigation.maxTopItems": ["Top entries before the rest go behind More"],
      "navigation.linkBudget": ["The most links all menus of the header hold together"],
      "desktopNav.variant": ["How the menu opens on computers"],
      "desktopNav.settings.promoImages": ["Category pictures in the panel"],
      "desktopNav.settings.open": ["The rail opens on a press, or stands beside every page"],
      "desktopNav.settings.flyouts": ["What each entry opens"],
      "mobileNav.variant": ["The phone menu, and whether the store draws its bottom bar", true],
      "mobileNav.settings.tabs": ["The bottom bar's tabs ([Templates](themes.md#templates))", true],
      "mobileNav.settings.drawer": ["How the menu opened from the bar shows its levels", true],
    },
  },
  {
    title: "Product card",
    intro: "One card for shelves, listings, search and related products. With a card skin only the fields count.",
    keys: {
      "card.variant": ["The card's layout"],
      "card.settings.facts": ["What stands under the title"],
      "card.settings.action": ["The add button"],
      "card.settings.hoverImage": ["The second photo under the pointer"],
      "card.fields": ["Custom fields on the card; a skin reads them in `product.fields`", true],
    },
  },
  {
    title: "Listing",
    intro: "Categories, collections, brands and search. With a listing skin only the keys marked below still count.",
    keys: {
      "listing.layout.variant": ["Cards, rows, or a shelf per sub-category"],
      "listing.layout.settings.maxShelves": ["The most shelves"],
      "listing.layout.settings.spacing": ["The gap between cards on a shelf"],
      "listing.searchLayout": ["Search results as the category layout, or their own"],
      "listing.descriptionPlacement": ["The description above or below the results"],
      "listing.filters.style": ["Where the filters stand; with a skin a `drawer` is a sidebar", true],
      "listing.filters.openByDefault": ["Filter groups start open; `false` with `bar-dropdowns`", true],
      "listing.filters.order": ["The order of the filter groups", true],
      "listing.filters.column": ["The sidebar's width in px", true],
      "listing.filters.rowPitch": ["The height of a filter's row in px", true],
      "listing.filters.label": ["The size of a filter's words in px", true],
      "listing.filters.searchPlacement": ["On search, a sidebar stays or becomes a drawer"],
      "listing.filters.ruled": ["The sidebar as one ruled list that scrolls by itself", true],
      "listing.toolbar": ["What stands above the results; with a skin only `category-banner` counts: it fills `data.image`", true],
      "listing.phoneLayout": ["Cards or rows on phones"],
      "listing.paging": ["Page numbers, a button, or loading while scrolling"],
      "listing.surface": ["The ground behind the whole listing", true],
      "listing.band": ["Where the title and the controls stand"],
      "listing.links": ["Sub-categories as chips or as tabs"],
      "listing.phoneBanner": ["The category banner on phones too"],
      "listing.maxColumns": ["The most columns; `null`: as `density` allows"],
    },
  },
  {
    title: "Product page",
    after: productLayoutTable,
    intro: "With a product page skin these keys draw the store's parts you place: `<Gallery />`, `<BuyForm />` and `<ProductModule />`.",
    keys: {
      "product.layout": ["How the page stands; the table below says what each layout fixes", true],
      "product.quantity": ["\"How many\" on the page; it is always in the cart", true],
      "product.secondButton": ["Add to cart and Buy now; `false`: the layout's one button", true],
      "product.emi": ["The cheapest monthly payment under the buttons", true],
      "product.whatsapp": ["The store's WhatsApp and phone number under the buttons", true],
      "product.below": ["The modules of the page, in order. `<ProductModule />` draws only a module this list names (`description` always)", true],
      "product.apps": ["Components of apps, in order", true],
      "product.fewFacts.below": ["A product with fewer facts to show (key details, options, offers) draws in another layout", true],
      "product.fewFacts.use": ["That layout: a ready-made one, or one of `layouts`", true],
    },
  },
  {
    title: "Pages and blog posts",
    skinned: false,
    intro: "How a content page and a post set the merchant's words. Their colours and letters are the tokens'.",
    keys: {
      "page.width": ["The words at reading width, or as wide as the page"],
      "page.image": ["Where the page's own photo stands"],
      "page.headings": ["`folded`: each heading opens its own words, for questions and answers"],
      "page.contents": ["A list of contents, once the words have four headings"],
      "post.width": ["As a page's"],
      "post.image": ["As a page's"],
      "post.headings": ["As a page's"],
      "post.contents": ["As a page's"],
      "post.byline": ["The author, the date and the reading time under the title"],
    },
  },
  {
    title: "Footer",
    intro: "The store's own footer. A footer skin replaces all of it: give your skin settings for its words.",
    keys: {
      "footer.variant": ["The footer's layout"],
      "footer.settings.tone": ["Its colours"],
      "footer.settings.style": ["Plain columns, or bands in the header's colours"],
      "footer.settings.tagline": ["Words under the logo"],
      "footer.settings.about": ["A paragraph about the store"],
      "footer.settings.copyright": ["The name after ©; empty: the store's"],
    },
  },
  {
    title: "The buyer's own pages",
    skinned: false,
    intro: "No skin draws these pages. The cart, the drawer and the payment step are arranged under `privatePages` ([Private pages](private-pages.md)).",
    keys: {
      "checkout.summary": ["The totals beside the payment or above it"],
      "checkout.paymentChoices": ["Payment methods as rows or tiles"],
      "receipt.layout": ["The receipt in one column or two"],
      "receipt.sections": ["The order of its cards, each once"],
      "account.navigation": ["The account's pages as tabs or a list at the side"],
    },
  },
];

/** What each product layout fixes and where its choices start, from the store's own table (product-layouts.ts). */
const LAYOUT_WORDS = {
  photos: "Photos on a computer: `one` large with small ones beside it, all in `pairs`, or all in a `column`",
  columns: "Columns on a wide computer",
  phonePhoto: "The most a photo takes of a phone's height, in percent",
  phoneStrip: "Small photos under the large one on a phone, from five photos on",
  facts: "The key facts: a table beside the photo, or one line",
  rows: "The rows on a computer: beside the photos, or below them",
  button: "The one button; the filled one of two",
  sum: "The filled button says what the buyer pays",
};
function productLayoutTable(layouts) {
  const ids = Object.keys(layouts);
  const cellsOf = (values) => values.map((value) => (typeof value === "object" ? code(JSON.stringify(value)) : value === undefined ? "" : code(String(value))));
  const starts = [...new Set(ids.flatMap((id) => Object.keys(layouts[id].starts)))];
  const fixed = Object.keys(layouts[ids[0]]).filter((key) => key !== "starts");
  const unknown = fixed.filter((key) => !LAYOUT_WORDS[key]);
  if (unknown.length > 0) throw new Error(`scripts/plugin-theme-reference.mjs: what a product layout fixes without words: ${unknown.join(", ")}.`);
  return [
    "What a layout fixes, and where its choices start. Nothing else depends on the layout.",
    "",
    `| | ${ids.map(code).join(" | ")} |`,
    `| --- |${" --- |".repeat(ids.length)}`,
    ...fixed.map((key) => `| ${LAYOUT_WORDS[key]} | ${cellsOf(ids.map((id) => layouts[id][key])).join(" | ")} |`),
    ...starts.map((key) => `| ${code(`product.${key}`)} starts as | ${cellsOf(ids.map((id) => layouts[id].starts[key])).join(" | ")} |`),
  ];
}

/** A leaf's values in words, from its JSON Schema. */
function valuesOf(schema) {
  const options = schema.anyOf ?? schema.oneOf;
  if (options) return [...new Set(options.map(valuesOf))].join(", ");
  if (schema.enum) return schema.enum.map(code).join(", ");
  if (schema.const !== undefined) return code(schema.const);
  if (schema.type === "null") return "`null`";
  if (schema.type === "boolean") return "`true`, `false`";
  if (schema.type === "integer" || schema.type === "number") return `${schema.minimum} to ${schema.maximum}`;
  if (schema.type === "string") return schema.maxLength ? `text, up to ${schema.maxLength} characters` : "text";
  if (schema.type === "array") {
    const count = schema.minItems && schema.minItems !== schema.maxItems ? `${schema.minItems} to ${schema.maxItems}` : schema.maxItems ? `up to ${schema.maxItems}` : "a list";
    return schema.items.enum ? `list of ${valuesOf(schema.items)}` : count;
  }
  throw new Error(`No words for ${JSON.stringify(schema).slice(0, 200)}`);
}

/** Every key below `schema` as path → values, a variant's own settings with the variants that take them. */
export function templateKeys(schema, path = "", keys = new Map()) {
  const variants = schema.oneOf?.every((option) => option.properties?.variant) ? schema.oneOf : null;
  if (variants) {
    const name = (option) => option.properties.variant.const;
    keys.set(`${path}variant`, variants.map((option) => code(name(option))).join(", "));
    const settings = new Map();
    for (const option of variants) {
      for (const [key, values] of templateKeys(option.properties.settings, `${path}settings.`)) {
        const byValues = settings.get(key) ?? settings.set(key, new Map()).get(key);
        byValues.set(values, [...(byValues.get(values) ?? []), name(option)]);
      }
      for (const [key, child] of Object.entries(option.properties)) {
        if (key !== "variant" && key !== "settings" && key !== "bindings") keys.set(`${path}${key}`, valuesOf(child));
      }
    }
    for (const [key, byValues] of settings) {
      const everywhere = byValues.size === 1 && [...byValues.values()][0].length === variants.length;
      keys.set(key, [...byValues].map(([values, names]) => (everywhere ? values : `${values} (${names.map(code).join(", ")})`)).join("; "));
    }
    return keys;
  }
  for (const [key, child] of Object.entries(schema.properties ?? {})) {
    if (child.properties || child.oneOf?.every((option) => option.properties?.variant)) templateKeys(child, `${path}${key}.`, keys);
    else keys.set(`${path}${key}`, valuesOf(child));
  }
  return keys;
}

const valueAt = (value, path) => path.split(".").reduce((at, key) => at?.[key], value);
/** The default theme's value; a list or words too long for a cell stay out. */
function defaultText(value) {
  if (value === undefined) return "";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text === "" ? "empty" : text.length > 60 ? "a list" : code(text);
}

/** The page, from the JSON Schemas of a template's tokens and blocks and the default theme. */
export function renderThemeTemplateReference({ version, tokens, blocks, defaults, productLayouts }) {
  const { colors, darkColors: _dark, pagePaint: _paint, ...plain } = tokens.properties;
  const tokenKeys = templateKeys({ properties: plain });
  const blockKeys = templateKeys(blocks);
  const words = new Map(PARTS.flatMap((part) => Object.entries(part.keys)));
  const same = (what, schema, written) => {
    const [missing, extra] = [schema.filter((key) => !written.includes(key)), written.filter((key) => !schema.includes(key))];
    if (missing.length + extra.length > 0) throw new Error(`scripts/plugin-theme-reference.mjs: ${what} without words: ${missing.join(", ") || "none"}; words without a key: ${extra.join(", ") || "none"}.`);
  };
  same("tokens", [...tokenKeys.keys()], Object.keys(TOKENS));
  same("colours", Object.keys(colors.properties), Object.keys(COLOURS));
  same("blocks", [...blockKeys.keys()], [...words.keys()]);
  const row = (cells) => `| ${cells.map(cell).join(" | ")} |`;
  const lines = [
    "<!-- Generated by `node scripts/plugin-contract.mjs` from packages/shared/src/storefront-theme. Do not edit by hand. -->",
    "",
    "# Template reference",
    "",
    `Every key of a template's \`tokens\` and \`blocks\` at \`themeVersion\` ${version}, its values and what the default theme has. \`defineManifest\` types the same keys, so your editor completes them and marks a wrong one. How a template works: [Build a theme](themes.md#templates).`,
    "",
    "- **`tokens` is all or nothing.** Set it, and every token below is required (`darkColors` may be `null` while no page is dark).",
    "- **A block may leave keys out**: they take the default theme's value, as long as you keep its `variant`. A list is never filled in: a `listing` block states `toolbar`, a `product` block states `below`, a `receipt` block states `sections`.",
    "",
    "## Tokens",
    "",
    "| Key | Values | Default theme | What it changes |",
    "| --- | --- | --- | --- |",
    ...[...tokenKeys].map(([key, values]) => row([code(key), values, defaultText(valueAt(defaults.tokens, key)), TOKENS[key]])),
    row(["`colors`, `darkColors`", "every colour below, as `#rrggbb`; `darkColors` may be `null`", "", "The colours of light and of dark pages"]),
    row(["`pagePaint`", "[a colour or a gradient](themes.md#templates)", "none", "The ground of every page the store draws"]),
    "",
    "### Colours",
    "",
    "| Key | Default theme | Where it shows |",
    "| --- | --- | --- |",
    ...Object.keys(colors.properties).map((key) => row([code(key), defaultText(defaults.tokens.colors[key]), COLOURS[key]])),
    "",
    "## Blocks",
    "",
    "The last column says whether the key still counts when your own skin draws that part.",
    "",
  ];
  for (const { title, intro, keys, skinned = true, after } of PARTS) {
    lines.push(`### ${title}`, "", intro, "", `| Key | Values | Default theme | What it changes |${skinned ? " With your skin |" : ""}`, `| --- | --- | --- | --- |${skinned ? " --- |" : ""}`);
    for (const [key, [what, counts]] of Object.entries(keys)) {
      lines.push(row([code(key), blockKeys.get(key), defaultText(valueAt(defaults.blocks, key)), what, ...(skinned ? [counts ? "counts" : "no"] : [])]));
    }
    lines.push("", ...(after ? [...after(productLayouts), ""] : []));
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

/** JSON as a person writes it: a value that fits in 120 columns on one line, else one entry a line. */
export function compactJson(value, indent = 0, column = indent) {
  const inline = (node) => Array.isArray(node) ? `[${node.map(inline).join(", ")}]`
    : node && typeof node === "object" ? (Object.keys(node).length === 0 ? "{}" : `{ ${Object.entries(node).map(([key, child]) => `${JSON.stringify(key)}: ${inline(child)}`).join(", ")} }`)
      : JSON.stringify(node);
  const one = inline(value);
  if (column + one.length <= 120 || !value || typeof value !== "object") return one;
  const pad = " ".repeat(indent + 2);
  const entries = Array.isArray(value)
    ? value.map((child) => `${pad}${compactJson(child, indent + 2)}`)
    : Object.entries(value).map(([key, child]) => `${pad}${JSON.stringify(key)}: ${compactJson(child, indent + 2, indent + 2 + JSON.stringify(key).length + 2)}`);
  return `${Array.isArray(value) ? "[" : "{"}\n${entries.join(",\n")}\n${" ".repeat(indent)}${Array.isArray(value) ? "]" : "}"}`;
}

/**
 * `docs/private-pages-reference.md`: every named part, hook, target and style
 * of the buyer's pages (`privatePageAnatomy()`), and a real theme's private
 * pages as its release sets them (`REFERENCE_PRIVATE_PAGES`).
 */
export function renderPrivatePagesReference({ anatomy, reference }) {
  return `<!-- Generated by \`node scripts/plugin-contract.mjs\` from packages/shared/src/storefront-theme. Do not edit by hand. -->

# Private pages reference

The lists behind [Design the buyer's private pages](private-pages.md).

## Anatomy

The contract a test pins: a renamed or removed part, hook or label fails the store's build. Each page's root carries \`data-private\`, each part's elements \`data-part\`, each host layout \`data-layout\` (with your hook on \`data-hook\`). Money rows carry \`data-summary-row\` (\`subtotal\`, \`add-on\`, \`delivery\`, \`discount\`, \`tax\`, \`total\`) on every surface, and \`items\` where the summary starts with that row. An app's block is drawn in a wrapper with \`data-buyer-ui-app\` inside its target's \`data-buyer-ui-target\`, and each of its nodes carries its kind on \`data-ui\` and its tone on \`data-tone\`. These hooks are for reading the page and for tests: you reach the store's parts and the apps' blocks only through tokens. A \`style\` line is a style target: the selector the store writes it at (\`<root>\` is the page's \`data-private\` root), the tokens it takes, \`fields\` where it holds fields, \`targets\` the apps' targets it draws inside itself, \`outside-when\` the variants that stand it on what its part stands on, \`bare\` a box of words only (no control drawn anywhere is checked on it), and \`outranks\` the rows it is never drawn smaller than.

\`\`\`text
${anatomy.map((line) => line.replace(/ layouts $/, " layouts none")).join("\n")}
\`\`\`

## A theme's private pages

The reference theme (a dark store with a light scheme), as its release sets this model: an arrangement with variants, tokens per scheme for the store's parts and the protection app's offer row, badge and status boxes, the store's controls in its header, and labels. Where the prototype's own colour reads under a floor, the nearest colour that passes stands in; the store's tests compile it against its light and dark palettes and show the prototype's own values refused.

\`\`\`json
${compactJson(reference)}
\`\`\`
`;
}

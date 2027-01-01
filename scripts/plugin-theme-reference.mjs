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
  primary: "Buttons and links", "primary-foreground": "Text on buttons",
  muted: "Tinted areas", "muted-foreground": "Helper text",
  accent: "Search and highlights", "accent-foreground": "Text on highlights",
  destructive: "Errors, and a reduced price",
  border: "Lines", input: "The edge of a field",
};

/** What each token changes. */
const TOKENS = {
  colorScheme: "Which colours buyers see: these, the dark ones, or what their device asks for",
  colorSchemeToggle: "A switch between light and dark in the header",
  typography: "The heading and text fonts, with a Bangla font for each",
  titles: "How large titles are",
  titleSide: "Titles at the start of the line or in the middle of the page",
  capitals: "Titles, menus and buttons in capital letters",
  radius: "Corners of cards, photos, fields and sheets; `arch` rounds the top of a photo",
  room: "The space between the parts of a page",
  buttonShape: "The corners of buttons",
  buttonEffect: "What a button does under the pointer",
  secondButton: "The button beside the main one",
  across: "Products side by side on a wide computer; fewer fit on smaller ones",
  acrossPhone: "Products side by side on a phone",
  gap: "The space between products; `touching`: next to none",
  imageRatio: "The shape of a product photo's frame on cards",
  photoFit: "A photo of another shape: stands whole in the frame, or fills it and is cut",
  photoGround: "What lies behind a photo: nothing, one colour, or every product on a colour of its own",
  headerTone: "The colours of the store's header",
  cartSign: "What stands for the cart, wherever the shop shows it",
  iconLine: "How heavy the lines of the shop's icons are",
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
      "topBar.variant": ["The line above the header"],
      "topBar.settings.text": ["The announcement; empty: no line, and `data.announcement` is empty", true],
      "topBar.settings.link": ["Where a press on it goes", true],
      "topBar.settings.icon": ["The icon before it; without one, none"],
      "header.variant": ["The header's layout"],
      "header.settings.talk": ["How a buyer reaches the shop from it: one button that asks, or the phone number"],
      "header.settings.over": ["The header lies over the first photo of the homepage"],
      "header.settings.menu": ["How categories open on a computer"],
      "header.settings.phoneMenu": ["How they open on a phone"],
      "navigation.source": ["The links of the menus: the merchant's own and the categories, his menu alone, or none", true],
      "mobileNav.variant": ["The menu alone on phones, or a bar of tabs at the foot too", true],
      "mobileNav.settings.tabs": ["The bar's tabs ([Templates](themes.md#templates))", true],
      "facts.delivery": ["The icon beside the delivery charge, in the delivery strip and under the buy buttons; without one, the store's own, as for the next three"],
      "facts.pickup": ["Beside pickup from a shop"],
      "facts.cod": ["Beside cash on delivery"],
      "facts.returns": ["Beside returns"],
    },
  },
  {
    title: "Product card",
    intro: "One card for shelves, listings, search and related products. With a card skin only the fields count.",
    keys: {
      "card.variant": ["The card's layout"],
      "card.settings.shape": ["Whether a card has a box, a line or nothing around it"],
      "card.settings.words": ["The words at the start of the line or in the middle"],
      "card.settings.line": ["The one line under the name: the facts of its kind, the pack, the brand, the colours or a few words"],
      "card.settings.price": ["How loud the price is"],
      "card.settings.button": ["How a buyer adds from the card"],
      "card.fields": ["Custom fields on the card; a skin reads them in `product.fields`", true],
    },
  },
  {
    title: "Listing",
    intro: "Categories, collections, brands and search. With a listing skin only the keys marked below still count.",
    keys: {
      "listing.layout.variant": ["Pictures, rows with facts, or a row per sub-category"],
      "listing.filters": ["The filters in a column at the left of a computer, or as buttons above the products", true],
      "listing.head": ["The top of the page: words alone, or with the category's photo"],
      "listing.photos": ["The categories' pictures, here and in the menu, fill their frames or show whole; without it, as each place needs"],
      "listing.groups": ["How sub-categories stand above the products"],
      "listing.more": ["How the next products come"],
    },
  },
  {
    title: "Product page",
    intro: "With a product page skin these keys draw the store's parts you place: `<Gallery />`, `<BuyForm />` and `<ProductModule />`.",
    keys: {
      "product.photos": ["Where the small photos stand on a computer, or all photos as a grid or a column", true],
      "product.width": ["How much of a computer's width the photos take", true],
      "product.phonePhotos": ["How a phone shows that there are more photos", true],
      "product.optionWords": ["How options in words look: sizes, lengths, amounts", true],
      "product.optionColours": ["How colours look", true],
      "product.facts": ["The key facts: a table, three large ones (`signs`), one line, or none", true],
      "product.details": ["How the description and the rest stand: open, folded, in tabs, or cut with \"Read more\"", true],
      "product.detailsAt": ["Beside the photos or below them", true],
      "product.buttons": ["Two buttons side by side, one above the other, or one alone", true],
      "product.buyNow": ["Buy now beside Add to cart", true],
      "product.amount": ["Where \"How many\" stands; it is always in the cart", true],
      "product.sum": ["The button says what the buyer pays", true],
      "product.bar": ["Where a bar with the button stays in sight while the page moves", true],
      "product.emi": ["The cheapest monthly payment under the buttons", true],
      "product.whatsapp": ["The store's WhatsApp and phone number under the buttons", true],
      "product.below": ["The modules of the page, in order. `<ProductModule />` draws only a module this list names (`description` always)", true],
      "product.apps": ["Components of apps, in order", true],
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
      "post.covers": ["The posts' photos in the list of posts fill their frames or show whole"],
      "post.byline": ["The author, the date and the reading time under the title"],
    },
  },
  {
    title: "Footer",
    intro: "The store's own footer. A footer skin replaces all of it: give your skin settings for its words.",
    keys: {
      "footer.variant": ["Groups of links, or one block"],
      "footer.settings.tone": ["Its colours"],
      "footer.settings.about": ["A line or two about the shop"],
    },
  },
  {
    title: "The buyer's own pages",
    skinned: false,
    intro: "No skin draws these pages. The cart, the drawer and the payment step are arranged under `privatePages` ([Private pages](private-pages.md)).",
    keys: {
      "cart.after": ["What a buyer sees after Add to cart"],
      "checkout.summary": ["The totals beside the payment or above it"],
      "checkout.paymentChoices": ["Payment methods as rows or tiles"],
      "receipt.layout": ["The receipt in one column or two"],
      "receipt.sections": ["The order of its cards, each once"],
      "account.navigation": ["The account's pages as tabs or a list at the side"],
    },
  },
];

/** A leaf's values in words, from its JSON Schema. */
function valuesOf(schema) {
  const options = schema.anyOf ?? schema.oneOf;
  if (options?.some((option) => option.properties?.source?.const === "none")) return 'an icon: `{ "source": "store", "name": "truck" }`, or `{ "source": "none" }`';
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
export function renderThemeTemplateReference({ version, tokens, blocks, defaults }) {
  const { colors, darkColors: _dark, ...plain } = tokens.properties;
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
    "- **A block may leave keys out**: they take the default theme's value, as long as you keep its `variant`. A list is never filled in: a `product` block states `below`, a `receipt` block states `sections`.",
    "",
    "## Tokens",
    "",
    "| Key | Values | Default theme | What it changes |",
    "| --- | --- | --- | --- |",
    ...[...tokenKeys].map(([key, values]) => row([code(key), values, defaultText(valueAt(defaults.tokens, key)), TOKENS[key]])),
    row(["`colors`, `darkColors`", "every colour below, as `#rrggbb`; `darkColors` may be `null`", "", "The colours of light and of dark pages"]),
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
  for (const { title, intro, keys, skinned = true } of PARTS) {
    lines.push(`### ${title}`, "", intro, "", `| Key | Values | Default theme | What it changes |${skinned ? " With your skin |" : ""}`, `| --- | --- | --- | --- |${skinned ? " --- |" : ""}`);
    for (const [key, [what, counts]] of Object.entries(keys)) {
      lines.push(row([code(key), blockKeys.get(key), defaultText(valueAt(defaults.blocks, key)), what, ...(skinned ? [counts ? "counts" : "no"] : [])]));
    }
    lines.push("");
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

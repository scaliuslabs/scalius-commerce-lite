#!/usr/bin/env node
// The few structural rules that behaviour tests cannot express: import
// boundaries, forbidden sinks, and Worker request isolation. Everything else
// belongs in a behaviour test. Each policy carries the production rule it
// protects and a `sample` that must violate it, so a regex that silently stops
// matching fails `check-source-policies.test.mjs`.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { collectCoreBoundaryViolations } from "./core-boundaries.mjs";
import { collectStorefrontClientViolations } from "./storefront-client-boundaries.mjs";
import { escapeRegExp } from "./text-escape.mjs";

const root = resolve(import.meta.dirname, "..");
const ts = createRequire(import.meta.url)("typescript");
const codeExtensions = new Set([".ts", ".tsx", ".astro", ".mjs", ".js"]);
/** The SDK build's git-ignored staging folders (scripts/build-plugin-sdk.mjs), built while tests run. */
const BUILD_STAGING = /^\.dist-(?:build|old)-/;

/**
 * The storefront parts of the built-in apps as `pnpm plugin` compiled them (scripts/plugin-build.mjs): the
 * apps' code and the SDK's, not the repository's. Our own apps' sources are judged in `plugins/`; an app
 * from outside (`installed-apps/`, in no policy's paths) by the package checks (scripts/plugin-package.mjs).
 */
const COMPILED_APPS = resolve(root, "apps/storefront/src/extensions/bundled");

/** Files under `path` (a file or directory), skipping tests, declarations, build output and generated code. */
export function codeFiles(path, extensions = codeExtensions) {
  const absolute = resolve(root, path);
  if (extensions.has(extname(absolute))) return [absolute];
  return readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "generated" || entry.name === "testing" || BUILD_STAGING.test(entry.name)) return [];
    const child = resolve(absolute, entry.name);
    if (child === COMPILED_APPS) return [];
    if (entry.isDirectory()) return codeFiles(child, extensions);
    if (!extensions.has(extname(entry.name)) || /\.test\.|\.d\.ts$/.test(entry.name)) return [];
    return [child];
  });
}

const storefront = "apps/storefront/src";

/** One country's facts as a literal, and the names that hold the launch market's (Bangladesh). */
const FIXED_PLACE = String.raw`(?:BD|BDT|US|USD|Asia/Dhaka|\+?880|৳|Bangladesh)`;
const LAUNCH_CONSTANT = String.raw`(?:DEFAULT_STORE_(?:COUNTRY|COUNTRY_NAME|CURRENCY|CURRENCY_SYMBOL|TIME_ZONE|REGION)|DEFAULT_CURRENCY|DELIVERY_HIERARCHY_COUNTRY|PLACE_ADDRESS_COUNTRY|LOCATION_COUNTRY)\b`;
/** Where a fixed fallback is right, each with why; a new one needs its own reason. */
const FIXED_FALLBACK_ALLOW = {
  "packages/shared/src/place-fields.ts": "addressCountry: an address given without a country is a Bangladesh one, by the data's own rule",
  "packages/shared/src/store-defaults.ts": "the launch market of a store that has not run store setup, in one place",
  "packages/shared/src/store-country-defaults.ts": "the table of what each country implies",
  "packages/shared/src/catalog-attributes.ts": "a store with no country yet reads numbers as the launch market does",
  "packages/core/src/modules/settings/store-money.ts": "a store with no saved currency: the settings document's own default",
  "packages/core/src/modules/onboarding/store-setup.service.ts": "store setup's own suggestion, which the merchant answers",
  "packages/core/src/modules/tax/region-match.ts": "an order with no address at a store with no location: the tax setup's own documented last answer",
  "packages/core/src/modules/checkout/cart-validation.ts": "callers inside core that pass no currency; every request passes the shop's",
  "packages/core/src/modules/checkout/manual-order-apps.ts": "a branch on the country already read, not a fallback",
  "packages/core/src/modules/orders/invoices/order-paper.ts": "invoices issued before orders held a currency (migration 0111) were all in taka",
  "packages/core/src/modules/objects/records.ts": "a codec context for a record that holds no money field (one that does is refused without it)",
  "packages/core/src/modules/analytics/reports/agreement.history.ts": "a test's made-up history, never shipped",
  "packages/core/src/modules/analytics/reports/reports.fixture.ts": "a test fixture",
  "apps/storefront/src/lib/currency.ts": "layoutCurrency: a page drawn without its layout",
  "apps/storefront/src/lib/checkout/shipping-country.ts": "shippingCountryOf and the form's start: a form that posts no country is Bangladesh's own",
  "apps/storefront/src/lib/checkout/quick-checkout.ts": "a branch on the country already read, not a fallback",
  "apps/storefront/src/lib/checkout/phone-field.ts": "a field drawn without its country, which CheckoutPhoneField always writes",
  "apps/storefront/src/components/CheckoutPhoneField.astro": "no country at all is accepted by the merchant's phone rule: the field still draws",
};

/**
 * paths: files or directories. forbid: no file may match any pattern.
 * require: every file must match every pattern. extensions: optional file filter.
 * optionalPaths: skip listed paths that do not exist (a copy of the repository may lack them).
 * allow: repo-relative files the policy does not cover, each with its reason.
 * sample: text that must violate the policy.
 */
/**
 * A `$.` literal (quoted or a template) that is not `$.member(.member)*`
 * directly followed by its closing quote, a member being a plain name or a
 * template slot: '$.a[0]', '$.a-b', '$."a b"', '$.a..b', '$.a.', '$..a', and
 * a path glued to an index ('$.a' || '[0]'). A bare '$.' (a prefix joined to
 * a name) passes, and so does prose ("$.50 off": it has a space and no
 * quote or bracket inside). Duck-typed like a RegExp for `policyViolations`.
 */
const JSON_MEMBER_PATH_LITERAL = {
  test(text) {
    const member = String.raw`(?:[A-Za-z0-9_]+|\$\{[^}\n]*\})`;
    const wellFormed = new RegExp(String.raw`^\$\.(?:${member}(?:\.${member})*)?$`);
    const literal = /(['"`])(\$\.(?:(?!\1)[^\n\\])*)\1/g;
    for (const match of text.matchAll(literal)) {
      const body = match[2];
      if (wellFormed.test(body)) {
        // A path glued to an index: '$.a' || '[0]'.
        if (/^\s*\|\|\s*(['"`])\[/.test(text.slice(match.index + match[0].length))) return true;
        continue;
      }
      const words = body.replace(/\$\{[^}\n]*\}/g, "x");
      if (/\s/.test(words) && !/["'\[\]]/.test(words)) continue;
      return true;
    }
    return false;
  },
  toString() {
    return "a JSON path literal that is not $.member(.member)* (JSON_MEMBER_PATH_LITERAL)";
  },
};

export const policies = [
  {
    rule: "a Worker's bindings arrive with the request (this.env, c.env, getWorkerEnv()), never by importing env from cloudflare:workers",
    why: "an entrance that hands the store another env (a test, a wrapper, a host of its own) is passed by, and the code beside it talks to a different database or key",
    paths: ["apps/api/src", storefront, "packages/core/src", "packages/shared/src", "packages/database/src"],
    forbid: [/import\s*(?:type\s*)?\{[^}]*\benv\b[^}]*\}\s*from\s*["']cloudflare:workers["']/],
    sample: 'import { WorkerEntrypoint, env as workerEnv } from "cloudflare:workers";',
  },
  {
    rule: "bytes and text become base64url, and come back, only through @scalius/shared/base64url",
    why: "every copy was the same five lines, and one that forgets the padding or the alphabet breaks a signature or a cursor on some values only",
    paths: ["apps/api/src", storefront, "apps/admin-v2/src", "packages/core/src", "packages/shared/src"],
    allow: {
      "packages/shared/src/base64url.ts": "the one place",
      "packages/shared/src/runtime-secrets.ts": "scripts/deploy.mjs loads it in plain Node, so it has no imports",
      "apps/api/src/plugins/testing/identity-fixture.ts": "the source of a test app, which has no imports",
    },
    forbid: [
      /\.replace(?:All)?\(\s*(?:\/\\+\+\/gu?|["']\+["'])\s*,\s*["']-["']\s*\)/,
      /\.replace(?:All)?\(\s*(?:\/-\/gu?|["']-["'])\s*,\s*["']\+["']\s*\)/,
      /\bbtoa\([\s\S]{0,200}?\)\s*\.replace\(\s*\/=/,
    ],
    sample: 'return btoa(binary).replace(/\\+/g, "-").replace(/\\//g, "_");',
  },
  {
    rule: "what a write changed is read from the rows it returns, never from the driver's count",
    why: "each provider reports its own number of changed rows under its own name, or none; RETURNING answers the same on all of them",
    paths: ["apps/api/src", "packages/core/src"],
    forbid: [/\bmeta\s*\??\.\s*changes\b/, /\.rowsAffected\b/],
    sample: "const voided = result.meta?.changes ?? 0;",
  },
  {
    rule: "a dashboard route writes roles, who holds them, and a person's grants and denials only through apps/api/src/routes/admin/access-changes.ts (changeAccess)",
    why: "it alone works out what everyone may do before and after and refuses a change that moves a right the caller lacks; a write beside it lets a lead give or take what they do not hold",
    paths: ["apps/api/src"],
    allow: { "apps/api/src/routes/admin/access-changes.ts": "the one place" },
    forbid: [
      /\.(?:insert|update|delete)\(\s*(?:userRoles|userPermissions|rolePermissions|roles)\s*\)/,
      /\b(?:assignRoleToUser|removeRoleFromUser|setUserPermissionOverride|removeUserPermissionOverride)\(/,
    ],
    sample: "await db.delete(userRoles).where(eq(userRoles.userId, id));",
  },
  {
    rule: "a database failure is read by its kind, marker or constraint (DatabaseError), never by its message text",
    why: "each engine words its errors differently and an engine bump rewords them: a text match that held on one provider silently stopped matching on another (a PostgreSQL foreign key read as a 500), and a substring matched errors it was never about (any message saying 'conflict' was retried as a write conflict). Each adapter maps its engine's errors once (packages/database/src/errors.ts, its per-engine fixture test proves the mapping)",
    paths: ["apps/api/src", "packages/core/src", "packages/database/src"],
    allow: {
      "packages/database/src/errors.ts": "the mapping from each engine's codes and messages",
      "packages/database/src/turso-adapter.ts": "the Turso transport's own statement diagnosis (SQL input errors)",
    },
    forbid: [
      // An engine's error vocabulary inside a string or regex that is matched.
      /\.(?:includes|startsWith|endsWith)\(\s*["'`][^"'`\n]*?(?:constraint failed|unique constraint|foreign key|check constraint|not null constraint|duplicate key|SQLITE_[A-Z]|bad json path|D1_ERROR|D1 DB is|database is (?:locked|busy)|write conflict|could not serialize)/i,
      /\/[^/\n]*?(?:constraint|unique|foreign key|primary key|duplicate key|SQLITE_[A-Z]|bad json path|D1_ERROR|D1 DB is|database is|write conflict|could not serialize)[^/\n]*\/[a-z]*\.(?:test|exec)\(/i,
      // A constraint or index name matched in error text.
      /\.includes\(\s*["'`][a-z0-9_]+_(?:unique|uidx|idx|pkey|check|nonnegative)["'`]/,
      /\/[^/\n]*[a-z0-9]_(?:unique|uidx|idx|pkey)\b[^/\n]*\/[a-z]*\.test\(/,
      /mentionsInOrder\([^)]*(?:constraint|_unique|_uidx|_idx|_pkey)/i,
      // A guard or trigger marker matched in error text.
      /\.includes\(\s*["'`][A-Z][A-Z0-9]*_[A-Z0-9_]{3,}["'`]\)/,
      /\/[A-Z][A-Z0-9]*_[A-Z0-9_|]{3,}\/[a-z]*\.test\(/,
    ],
    sample: 'if (/UNIQUE constraint failed: brands\\.slug/i.test(error.message)) throw slugTaken();',
  },
  {
    rule: "numbers, money, dates, lists and plurals are formatted through @scalius/shared/locale-format",
    why: "one Intl layer, keyed by the reader's language and the store's country (CLDR); a hard-coded locale (en-US, en-IN, en-GB) writes a store abroad in another country's format",
    paths: [storefront, "apps/admin-v2/src", "apps/api/src", "packages/core/src", "packages/shared/src", "packages/plugin-sdk/src", "plugins"],
    allow: {
      "packages/shared/src/locale-format.ts": "the layer itself",
      "packages/shared/src/locale-words.ts": "the layer's lists, plurals, relative times and units",
      "packages/shared/src/store-defaults.ts": "checks that the runtime knows a time zone",
      "apps/admin-v2/src/lib/time-zone-options.ts": "names about 600 zones once each for the picker's search, which would only churn the layer's cache",
    },
    forbid: [/\bIntl\.(?:NumberFormat|DateTimeFormat|RelativeTimeFormat|PluralRules|ListFormat)\s*\(/, /\.toLocale(?:Date|Time)?String\(/],
    sample: 'const total = new Intl.NumberFormat("en-IN").format(amount);',
  },
  {
    rule: "storefront scripts write a buyer's words from the page's catalogue, never an English literal",
    why: "a script that sets text or a label to an English string shows English on a Bangla store; markup words are checked by buyerEnglishViolations, script words here (apps/storefront/src/lib/*-copy.ts, or a data attribute the page fills)",
    paths: [storefront, "plugins"],
    extensions: [".ts", ".tsx", ".astro"],
    forbid: [
      /\.(?:textContent|innerText|placeholder|title|ariaLabel)\s*=\s*["'`][^"'`$]*[A-Za-z]{3,}/,
      /setAttribute\(\s*["'](?:aria-label|aria-description|title|placeholder|alt)["']\s*,\s*["'`][^"'`$]*[A-Za-z]{3,}/,
    ],
    sample: 'status.textContent = "This action could not be completed. Try again.";',
  },
  {
    rule: "a read turns a stored media object key into a URL only through storedMediaUrl or storedObjectKeyUrl",
    why: "the key validator throws on a key no write path accepts, and SQL outside them can store one: a read that throws on it fails a buyer's page for a row it may not even show, and its cached answer then depends on a row it never declared (the cache gate's stale compare page). The two readers return null, log the row and declare it (packages/core/src/integrations/storage.ts)",
    paths: ["apps/api/src", "packages/core/src"],
    allow: { "packages/core/src/integrations/storage.ts": "the readers themselves, and the upload paths that publish a key they just validated" },
    forbid: [/\b(?:getPublicMediaUrl|getCurrentPublicMediaUrl|getCurrentMediaUrl)\s*\(/],
    sample: "url: getCurrentMediaUrl(row.objectKey, row.variantWidth),",
  },
  {
    rule: "storefront money is formatted through @/lib/currency, never the shared formatters directly",
    why: "the storefront wrapper writes amounts in the page's digits (৳১,৭৫০ on a Bangla page); the shared formatters default to Latin digits, so a direct import mixes digit systems on one page",
    paths: [storefront],
    allow: { "apps/storefront/src/lib/currency.ts": "the wrapper itself" },
    forbid: [/import\s*\{[^}]*\bformat(?:Money|Price)\b[^}]*\}\s*from\s*["']@scalius\/shared\/currency["']/],
    sample: 'import { formatMoney } from "@scalius/shared/currency";',
  },
  {
    rule: "every DndContext says its moves by name in the dashboard's language (useDragWords)",
    why: "dnd-kit's own words are English and read out internal ids: 'Draggable item navitem_qzTD… was moved over droppable area after:navitem_4Dbh…' (apps/admin-v2/src/components/admin/shared/drag-words.ts)",
    paths: ["apps/admin-v2/src"],
    extensions: [".tsx"],
    forbid: [/<DndContext\b(?![\s\S]{0,500}\baccessibility=)/],
    sample: "<DndContext sensors={sensors} onDragEnd={finish}>",
  },
  {
    rule: "a press that must keep the focus cancels mousedown, never pointerdown or touchstart",
    why: "WebKit sends no click for a tap whose pointerdown was cancelled: on an iPhone the tapped city, address or editor button did nothing. A cancelled mousedown keeps the focus and lets the click come (apps/storefront/src/lib/checkout/location-combobox.ts)",
    paths: [storefront, "apps/admin-v2/src", "plugins"],
    extensions: [".ts", ".tsx", ".astro"],
    forbid: [/(?:["'](?:pointerdown|touchstart)["'],\s*|on(?:PointerDown|TouchStart)=\{)\(?event\)?\s*=>\s*event\.preventDefault\(\)/],
    sample: 'list.addEventListener("pointerdown", (event) => event.preventDefault(), listen);',
  },
  {
    rule: "storefront templates, order numbers and counts are written in the page's digits through @/lib/checkout-text and @/lib/store-time-zone",
    why: "the shared template filler writes a number with String(n) and the shared order number is Latin, so a Bangla page read '1টি কিনলে', 'অর্ডার #1105' and a cart badge '1' (apps/storefront/src/lib/checkout-text.ts)",
    paths: [storefront],
    allow: { "apps/storefront/src/lib/checkout-text.ts": "the wrapper itself" },
    forbid: [
      /import\s*\{[^}]*\b(?:formatCheckoutLanguageText|formatOrderNumber|formatBdMobile)\b[^}]*\}\s*from\s*["']@scalius\/shared\/(?:checkout-language(?:-format)?|order-utils|phone-input)["']/,
      /\.textContent\s*=[^;\n]*\bString\(\s*[A-Za-z_$][\w$.]*\s*\)/,
      // A number made text before it fills a template: String(n), `${n}` or `${n}%`, n.toFixed().
      /checkoutText\([^;\n]*:\s*(?:String\(|`\$\{[^}`]+\}%?`)/,
      /checkoutText\([^;\n]*\.toFixed\(/,
      /=>\s*String\(Math\./,
    ],
    sample: 'badge.textContent = String(count);',
  },
  {
    rule: "the API sends order numbers unformatted; the reader writes them in its digits",
    why: "gift cards, inbox threads, reviews, warranties and staff alerts sent '#1234' already formatted, so the Bangla dashboard and storefront showed Latin digits beside #১২৩৪ elsewhere (formatOrderNumberIn)",
    paths: ["apps/api/src", "packages/core/src"],
    allow: {
      "apps/api/src/agent-access/approval-records.ts": "an approval's record names are written for the agent too; the dashboard rewrites an order's in its digits (orderNumberText)",
      "apps/api/src/background/notifications.ts": "a message's order number, put in the buyer's digits when the template fills (orderNumberTextIn)",
      "apps/api/src/notification-content/gift-card.ts": "a message's order number, put in the buyer's digits when the template fills",
      "packages/core/src/modules/notifications/conversation-notifications.ts": "a message's order number, put in the reader's digits before it is written",
      "packages/core/src/modules/orders/csv-export.ts": "an export keeps Latin digits for other systems",
      "packages/core/src/modules/inventory/inventory-movement-artifacts.ts": "an export keeps Latin digits for other systems",
    },
    forbid: [/import\s*\{[^}]*\bformatOrderNumber\b[^}]*\}\s*from\s*["']@scalius\/shared\/order-utils["']/],
    sample: 'import { formatOrderNumber } from "@scalius/shared/order-utils";',
  },
  {
    rule: "the dashboard shows phones in its own digits through ~/lib/phone-display",
    why: "a phone is read aloud, so it takes the reader's digits like the storefront's (formatPhoneIn); the Bangla dashboard and invoice once showed 01711-000111 beside Bangla digits everywhere else. Links and fields keep Latin",
    paths: ["apps/admin-v2/src"],
    allow: { "apps/admin-v2/src/lib/phone-display.ts": "the wrapper itself" },
    forbid: [/import\s*\{[^}]*\bformatPhoneForDisplay\b[^}]*\}\s*from\s*["']@scalius\/shared\/phone-input["']/],
    sample: 'import { formatPhoneForDisplay } from "@scalius/shared/phone-input";',
  },
  {
    rule: "the dashboard writes order numbers in its own digits through ~/lib/order-number",
    why: "the shared formatOrderNumber is Latin, so the Bangla dashboard and its invoice read 'অর্ডার #1017' while the storefront read '#১০১৭'; an order number takes the reader's digits on every surface written in a language (formatOrderNumberIn)",
    paths: ["apps/admin-v2/src"],
    allow: { "apps/admin-v2/src/lib/order-number.ts": "the wrapper itself" },
    forbid: [/import\s*\{[^}]*\bformatOrderNumber\b[^}]*\}\s*from\s*["']@scalius\/shared\/order-utils["']/],
    sample: 'import { formatOrderNumber } from "@scalius/shared/order-utils";',
  },
  {
    rule: "every order-status surface words its tracker, updates and shipments through presentOrderTracking",
    why: "order success relabelled the API's English steps without wording them by key, so a Bangla receipt read 'Order placed / Confirmed / On its way' while /track-order read Bangla (apps/storefront/src/lib/account-format.ts)",
    paths: [storefront],
    allow: {
      "apps/storefront/src/lib/account-format.ts": "presentOrderTracking itself",
      "apps/storefront/src/lib/order-line-groups.ts": "the pickup and no-delivery relabelling it calls",
    },
    forbid: [/\b(?:wordOrderTracking|relabelOrderProgress|relabelOrderTimeline)\(/],
    sample: "const progress = relabelOrderProgress(tracking.progress, order, copy);",
  },
  {
    rule: "the storefront writes every number, amount and date in the page's language, through store-time-zone.ts and currency.ts",
    why: "a format that took a language was handed the language of the store's words, English where it has none of its own: a German page read €18,99 beside €3.99, and 'Dec 25' stood on a Japanese one",
    paths: [storefront],
    allow: {
      "apps/storefront/src/lib/store-time-zone.ts": "numbers and dates in the page's language",
      "apps/storefront/src/lib/currency.ts": "amounts in the page's language",
    },
    forbid: [
      /import \{[^}]*\b(?:formatNumber|formatDateTime|localeDigits|formatRelativeTime)\b[^}]*\} from "@scalius\/shared\/locale-/,
      /import \{[^}]*\b(?:formatMoney|formatPrice|formatAmount|placeMoneySymbol)\b[^}]*\} from "@scalius\/shared\/(?:currency|money-format)"/,
    ],
    sample: 'import { formatNumber } from "@scalius/shared/locale-format";\n',
  },
  {
    rule: "a buyer surface names an order line through buyerLineNames; product_name is the merchant's record",
    why: "a line's translated name was lost after the cart: the receipt, the account, e-mails and downloads read product_name, in the store's language",
    paths: ["packages/core/src/", "apps/api/src/"],
    allow: {
      "packages/core/src/modules/orders/admin/list.ts": "staff",
      "packages/core/src/modules/orders/admin/detail.ts": "staff, with the buyer's name beside it",
      "packages/core/src/modules/orders/admin/line-answers.ts": "the staff timeline, and the cart apps price",
      "packages/core/src/modules/orders/admin/order-edit-read.ts": "staff's preview, and the copy more of a line is sold under, with the buyer's name beside it",
      "apps/api/src/routes/admin/orders/detail.ts": "staff, with the buyer's name beside it",
      "apps/api/src/agent-access/approval-records.ts": "staff",
      "packages/core/src/modules/warranty/claims.ts": "staff's claims, and a claim's subject as staff file it",
      "packages/core/src/modules/warranty/coverage.ts": "apps' warranty resource",
      "apps/api/src/events/representations.ts": "apps' order, with `buyer` beside it",
      "packages/core/src/modules/orders/invoices/order-reader.ts": "both copies of an invoice (asBuyerReads)",
      "packages/core/src/modules/notifications/order-email.ts": "the buyer's and the staff's message (asBuyerReads)",
      "packages/core/src/modules/reviews/lines.ts": "the variant a public review shows, in the store's words",
      "packages/core/src/modules/reviews/apps.ts": "the variant a public review shows, in the store's words",
    },
    forbid: [/\borderItems\.(?:productName|variantLabel)\b/],
    sample: "productName: orderItems.productName,",
  },
  {
    rule: "messages and invoices write numbers, money and dates through readerFormat, never in the language of their words",
    why: "a German buyer's email said \"€1,258 due by October 31, 2026\" about an order whose pages read \"1.258 €\" and \"31. Oktober 2026\"",
    paths: ["packages/core/src/modules/notifications/", "apps/api/src/notification-content/", "packages/core/src/modules/orders/invoices/"],
    allow: {
      "packages/core/src/modules/notifications/message-copy.ts": "staff notices in one written language",
      "packages/core/src/modules/notifications/notification-templates.service.ts": "a refusal's English sentence",
    },
    forbid: [/import \{[^}]*\b(?:formatNumber|formatDateTime|localeDigits|numberLocale|dateLocale|formatMoney|formatPrice|formatAmount|moneyLocale)\b[^}]*\} from "@scalius\/shared\//],
    sample: 'import { formatMoney } from "@scalius/shared/currency";\n',
  },
  {
    rule: "the storefront names countries and currencies through country-name.ts, in the language of the words around them",
    why: "a German page whose words are English asked \"Shopping from Bangladesch?\" and offered \"Deutschland (EUR)\" under \"Country/region\"",
    paths: [storefront],
    allow: { "apps/storefront/src/lib/country-name.ts": "the one place" },
    forbid: [/DisplayNames\([^)]*type(?:: "(?:region|currency)"|\s*\})/, /\b(?:countryName|countryChoices|currencyName|formatOrderPlaces|formatAddressLines)\([^;\n]*(?<!storefrontLanguage\()pageLanguage\(\)/],
    sample: 'const name = countryName(code, pageLanguage());\n',
  },
  {
    rule: "storefront pages keep no unload or beforeunload listener, so Back restores them from the back/forward cache",
    why: "an unload listener, and in Firefox a beforeunload one, makes a page ineligible for the back/forward cache, so Back reloads it; the lazy-script loader once added one on every page (apps/storefront/src/scripts/lazy-script.ts listens only for the moment a stale page reloads)",
    paths: [storefront, "plugins"],
    allow: { "apps/storefront/src/scripts/lazy-script.ts": "listens only from a stale page's reload to its notice, then removes the listener" },
    forbid: [/addEventListener\(\s*["'](?:before)?unload["']/, /\bon(?:before)?unload\s*=/],
    sample: 'window.addEventListener("beforeunload", () => { leaving = true; });',
  },
  {
    rule: "a saved order's money and free-line presentation is defined once, in @scalius/shared/order-money-presentation",
    why: "the dashboard and storefront each kept a copy (order-tax-presentation.ts) and the copies drifted: the receipt showed a free gift at full price while the dashboard and invoice showed it free",
    paths: [storefront, "apps/admin-v2/src", "apps/api/src", "packages/core/src"],
    forbid: [/\b(?:function\s+|(?:const|let|var)\s+)(?:resolveSavedOrderMoneySummary|hasSavedOrderLineMoney|resolveSavedOrderLineMoney|isFreeOrderLine)\b/],
    sample: "export function resolveSavedOrderMoneySummary(order) { return null; }",
  },
  {
    rule: "a count cut short is formatNumber(99) and a plus, never written \"99+\"",
    why: "the sidebar's review count stood in English digits in the Bangla dashboard, beside the inbox's in Bangla ones",
    paths: ["apps/admin-v2/src"],
    forbid: [/["'`]\d+\+["'`]/],
    sample: '{pending > 99 ? "99+" : formatNumber(pending)}',
  },
  {
    rule: "a count handed to a dashboard message is the number, never formatNumber(count)",
    why: "t() writes a number in the store's format and picks the plural word from it; a pre-formatted string ('1,200') has no plural category and the dashboard once printed the raw plural text (apps/admin-v2/src/i18n/index.ts)",
    paths: ["apps/admin-v2/src"],
    forbid: [/\b(?:count|rows|images|skus|units|variants):\s*formatNumber\(\s*[^(),]+\)/],
    sample: 't("products", { count: formatNumber(total) })',
  },
  {
    rule: "dashboard provider secrets use SecretInput, never a bare password field",
    why: "browsers ignore autocomplete=off on password fields: a GA4 API secret filled with the staff member's saved dashboard password (Save would have sent it to Google) and their email landed in the settings search (apps/admin-v2/src/components/admin/shared/SecretInput.tsx)",
    paths: ["apps/admin-v2/src"],
    allow: {
      "apps/admin-v2/src/components/admin/shared/SecretInput.tsx": "the field itself",
      "apps/admin-v2/src/components/admin/account-settings/TwoFactorSetup.tsx": "confirms the staff member's own password (current-password)",
    },
    forbid: [/type=["']password["']/],
    sample: '<Input id="ga4-api-secret" type="password" autoComplete="off" />',
  },
  {
    rule: "dashboard values compare through sameFormValue (useFormDirty for react-hook-form), never JSON.stringify",
    why: "a JSON string is key-order sensitive and turns NaN, files and dates into look-alikes, so a draft rebuilt in another key order stayed dirty after its edits were undone (apps/admin-v2/src/lib/form-values.ts; apps/admin-v2/DESIGN.md, Saving)",
    paths: ["apps/admin-v2/src"],
    forbid: [/[!=]==\s*JSON\.stringify\(/, /JSON\.stringify\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)\s*[!=]==/],
    sample: "const dirty = JSON.stringify(draft) !== JSON.stringify(saved);",
  },
  {
    rule: "storefront never imports server-only packages (@scalius/core, @scalius/database)",
    why: "the storefront Worker must not bundle domain services or database credentials",
    paths: [storefront],
    forbid: [/from\s+["']@scalius\/(?:core|database)(?:\/|["'])/, /import\(\s*["']@scalius\/(?:core|database)/],
    sample: 'import { getDb } from "@scalius/database/client";',
  },
  {
    rule: "storefront and dashboard code read only the bundler's built-in import.meta.env flags, never process.env",
    why: "the build replaces any other import.meta.env name with its local value, and a bare import.meta.env (even in a comment) with every variable the file names; runtime values come from the Worker env or the API (apps/storefront/integrations/build-env-isolation.mjs)",
    paths: [storefront, "apps/admin-v2/src"],
    allow: { "apps/storefront/src/gallery/shops.ts": "the gallery's own server in Node, never in a build: a file of photos for a look at the samples, named for one run" },
    forbid: [/\bimport\.meta\.env\b(?!\.(?:DEV|PROD|SSR|MODE|BASE_URL)\b)/, /\bprocess\.env\b/],
    sample: "const secret = import.meta.env.SCALIUS_SECRET;",
  },
  {
    rule: "@scalius/database and @scalius/shared are imported by subpath only",
    why: "the packages have no root export; a root import breaks the Worker bundle",
    paths: ["apps/api/src", storefront, "apps/admin-v2/src", "packages/core/src", "packages/cli/src"],
    forbid: [/from\s+["']@scalius\/(?:database|shared)["']/],
    sample: 'import { schema } from "@scalius/database";',
  },
  {
    rule: "@scalius/core domains are imported only through their entries (@scalius/core/modules/<domain> or /browser)",
    why: "a domain's index.ts and browser.ts are its public API; deeper paths couple callers to internals (packages/core/package.json exports nothing else)",
    paths: ["apps/api/src", "apps/admin-v2/src", "packages/core/src", "packages/cli/src"],
    forbid: [/["']@scalius\/core\/modules\/[^/"']+\/(?!browser["'])[^"']*["']/],
    sample: 'import { listOrders } from "@scalius/core/modules/orders/admin/list";',
  },
  {
    rule: "the dashboard imports @scalius/core domains only through their browser entries",
    why: "a domain index carries database, provider SDK and Worker code; browser.ts is the pure, closed subset the dashboard may compile and bundle",
    paths: ["apps/admin-v2/src"],
    forbid: [/from\s+["']@scalius\/core\/modules\/[^/"']+["']/],
    sample: 'import type { OrderListItem } from "@scalius/core/modules/orders";',
  },
  {
    rule: "storefront and dashboard code never import the address metadata table (@scalius/shared/address-metadata*)",
    why: "the whole libaddressinput table stays in the API Worker, which serves one country's rules at a time (GET /api/v1/address-rules/{countryCode}); browser code imports @scalius/shared/address only (MARKETS-DESIGN step 3a)",
    paths: [storefront, "apps/admin-v2/src"],
    forbid: [/["']@scalius\/shared\/address-metadata/],
    sample: 'import { addressRulesFor } from "@scalius/shared/address-metadata";',
  },
  {
    rule: "checkout payment handlers, the payment methods' presentation, the no-JavaScript order form (lib/cart/server.ts) and the account order card form write no buyer words: each failure or name is a checkout-language key",
    why: "the handlers' English (\"Cash on delivery\", \"Payment form not ready\", Stripe's own messages) reached Bangla buyers at payment, and so did the cart server's and the account card form's; the page's checkout language (en + bn presets, merchant edits) is the one source, through CheckoutCopyError and handlers/failure.ts",
    paths: [`${storefront}/lib/checkout/handlers`, `${storefront}/lib/checkout/gateway-presentation.ts`, `${storefront}/lib/cart/server.ts`, `${storefront}/lib/account-order-detail.ts`],
    forbid: [
      // A sentence or a capitalised word where a buyer reads it (copy keys are camelCase words).
      /\b(?:error|label|desc|description|buyerLabel|message|title)\s*:\s*(?:["'`][A-Z]|["'`][^"'`\n]*\s[^"'`\n]*["'`])/,
      // A raw error or provider message handed to the buyer.
      /\berror\s*:\s*[\w.?]*\.message\b/,
      /\bthrow new Error\(/,
    ],
    sample: 'return { success: false, error: "Payment form not ready. Please wait a moment." };',
  },
  {
    rule: "storefront never puts receipt proof or bearer tokens in URLs or DOM attributes",
    why: "receipt proof travels only in httpOnly cookies and API headers/bodies; URLs and DOM leak to history, referrers, analytics",
    paths: [storefront],
    forbid: [
      /searchParams\.(?:set|append)\(\s*["'`](?:token|receipt_?token|receiptToken|receiptProof|proof)["'`]/,
      /[?&](?:receipt_?token|receiptToken|receiptProof)=/i,
      /data-[\w-]*receipt-?(?:token|proof)[\w-]*=/i,
      /data-[\w-]+=\{[^}]*\breceipt(?:Token|Proof)\b/,
    ],
    sample: "url.searchParams.set(\"receiptToken\", receiptToken);",
  },
  {
    rule: "a missing country, currency, time zone or phone code falls back to the page market's or the store's, never to a fixed one",
    why: "a signed-in buyer in Germany with no saved address was given Bangladesh's address form (`saved?.countryCode || \"BD\"`), and a card drawn without its currency said taka in a euro store: the fixed fallback looks right in every Bangladesh store and is wrong in every other. A form starts in homeCountry, getStoreRegion or defaultShippingCountry; money comes from layoutCurrency or the record; an address somebody gave without a country is addressCountry's",
    paths: [storefront, "apps/admin-v2/src", "packages/core/src", "packages/shared/src"],
    allow: FIXED_FALLBACK_ALLOW,
    forbid: [
      new RegExp(String.raw`(?:\?\?|\|\|)=?\s*(?:["'\x60]${FIXED_PLACE}["'\x60]|${LAUNCH_CONSTANT})`),
      // A default parameter or property, and a condition's other branch.
      new RegExp(String.raw`\w\??(?::\s*\w+)?\s=\s(?:["'\x60]${FIXED_PLACE}["'\x60]|${LAUNCH_CONSTANT})\s*[,)}]`),
      new RegExp(String.raw`\?[^?:;\n]*:\s*(?:["'\x60]${FIXED_PLACE}["'\x60]|${LAUNCH_CONSTANT})\s*[;,)}]`),
    ],
    sample: 'const savedCountry = saved?.countryCode || "BD";',
  },
  {
    rule: "two parts of a class list meet with a space between them",
    why: "\"duration-slow\" + \"fixed inset-x-0\" is the class duration-slowfixed: nothing held the cart drawer, it opened below the page's end, and to every test it was visible",
    paths: ["apps/storefront/src", "apps/admin-v2/src", "packages/shared/src", "plugins"],
    allow: {},
    forbid: [
      // …a class with a dash, the quote, +, the quote, and a class again: with a dash, a state or a width before it, or one that places.
      /(?:^|[\s"])(?:[\w[\]=&>-]+:)*[a-z]+-[\w[\]./%()-]*[\w\])]"\s*\+\s*"(?:(?:[\w[\]=&>-]+:)+[a-z]|[a-z]+-[\w[\]]|(?:fixed|absolute|relative|sticky|flex|grid|block|hidden)[\s"])/m,
    ],
    sample: '"transition-transform duration-slow"\n  + "fixed inset-x-0 bottom-0"',
  },
  {
    rule: "the cart and the checkout replace a part of the page through redraw (apps/storefront/src/lib/redraw.ts)",
    why: "these parts are drawn again after every answer, and a raw replacement drops the focus of the button just pressed on <body>: by keyboard the second press on a quantity's + did nothing",
    paths: ["apps/storefront/src/lib/cart", "apps/storefront/src/lib/checkout", "apps/storefront/src/lib/add-on-row.ts"],
    allow: {
      "apps/storefront/src/lib/cart/rule-errors.ts": "a banner of sentences: no control in it",
      "apps/storefront/src/lib/add-on-row.ts": "drawn by the cart page and the drawer, and the cart page holds the focus around it (holdFocus): importing it here would load it on every page",
      "apps/storefront/src/lib/cart/line-input-controls.ts": "returns the focus itself: the control it drew may have moved to another line or panel",
      "apps/storefront/src/lib/checkout/payment-choices.ts": "clears the methods for the payment page, which holds the focus around the whole drawing (holdFocus)",
      "apps/storefront/src/lib/checkout/place-list.ts": "options of a list whose search box, or the list itself, keeps the focus",
      "apps/storefront/src/lib/checkout/place-sheet.ts": "a sheet's next step: it gives the focus to the new step itself, and draws constant icons",
      "apps/storefront/src/lib/checkout/location-combobox.ts": "a constant icon",
      "apps/storefront/src/lib/checkout/address-autocomplete.ts": "options of a list whose input keeps the focus",
      "apps/storefront/src/lib/checkout/location-select.ts": "a select's own options: the select keeps the focus",
      "apps/storefront/src/lib/checkout/address-problems.ts": "a datalist's options: its input keeps the focus",
    },
    forbid: [/\.innerHTML\s*=(?!=)/, /\.replaceChildren\s*\(/],
    sample: "container.innerHTML = lines.join('');",
  },
  {
    rule: "a product's gallery follows a choice within its strip of thumbnails (apps/storefront/src/scripts/reveal-in-strip.ts), never by moving the page",
    why: "scrollIntoView scrolls every box around the thumbnail, the page too: choosing a colour under a tall photo took the page away under the buyer's pointer, on every layout whose thumbnails stand below the fold.",
    paths: ["apps/storefront/src/components/product/scripts/gallery.ts"],
    forbid: [/\.scrollIntoView\b/],
    sample: 'target.scrollIntoView({ block: "nearest" });',
  },
  {
    rule: "every HTML sink takes sanitizeHtml's SafeHtml (renderRichHtml, innerHtml) or is a listed safe source",
    why: "merchant rich text once reached a sink raw and ran a noscript payload as script in a super admin's dashboard; Astro's set:html takes any string, so the SafeHtml type alone guards nothing there. Every set:html (outside script and style), dangerouslySetInnerHTML, innerHTML/outerHTML assignment, insertAdjacentHTML, document.write, TipTap setContent and `as SafeHtml` is refused unless this list says why its file is safe",
    paths: ["apps", "packages", "plugins"],
    allow: {
      "packages/shared/src/html-sanitize.ts": "the sanitizer: the only producer of SafeHtml",
      "packages/shared/src/html-parse.browser.ts": "the dashboard's parser for the sanitizer: it reads untrusted markup into plain nodes through an inert createHTMLDocument (no browsing context: nothing runs or loads) and never inserts anything into a page",
      "packages/shared/src/html-sanitize.corpus.ts": "a test corpus: it reads sanitized output into a detached DOM to prove the output inert; never shipped",
      "apps/admin-v2/src/lib/safe-html.ts": "the dashboard's one sink helper, innerHtml(html: SafeHtml)",
      "apps/admin-v2/src/lib/print-page.ts": "a page to print (the API's paper, an app's), in a hidden sandboxed frame of its own: no script runs in it, nothing leaves it, and an app's pictures load only from its approved hosts",
      "packages/plugin-sdk/examples/pos/src/screens/till.ts": "the example till's constant markup, no value in it, in the sealed frame an app's screen has",
      "apps/admin-v2/src/components/admin/orderview/OrderPapers.tsx": "an order's papers built by renderOrderPaper (core), every value it interpolates escaped by @scalius/shared/paper's text(), and their constant stylesheet",
      "packages/plugin-sdk/src/storefront/testing.ts": "mountIsland puts an app's own markup into its test's document",
      "apps/admin-v2/test-support/polish.browser.mjs": "a browser test harness page, not shipped",
      "apps/admin-v2/test-support/tiptap.browser.mjs": "a browser test harness page, not shipped",
      "apps/storefront/test-support/buyer-chrome-css.differential.browser.mjs": "a browser test harness page (an empty document), not shipped",
      "apps/storefront/test-support/private-pages.mutations.mjs": "the private pages gate's known-bad rewrites: source text the test gallery serves under a mutation, never shipped",
      "packages/plugin-sdk/src/storefront/jsx-runtime.ts": "an app's JSX becomes a string the storefront sanitizes with sanitizePluginHtml before it renders it",
      "apps/storefront/src/lib/add-on-row.ts": "code-built markup: every value it interpolates goes through escapeHtml",
      "apps/storefront/src/lib/redraw.ts": "the sink behind redrawHtml, whose every caller this policy judges",
      "apps/storefront/src/components/AddOnRow.astro": "the add-on row built by lib/add-on-row.ts, every value escaped",
      "apps/storefront/src/components/apps/AppComponent.astro": "app markup written by sanitizePluginHtml (the shared HTML writer)",
      "apps/storefront/src/components/private/PrivateChrome.astro": "a theme's chrome on a buyer page: sanitizePluginHtml's markup rebuilt by inertChromeHtml (the shared HTML writer), its shadow root's style built by buyerChromeShadowStyle from two store URLs, and a constant inline script",
      "apps/storefront/src/layouts/Layout.astro": "the merchant's own head and body scripts (Settings, custom scripts), a deliberate feature; the theme's private-page look, host token rules compiled on save from typed values (compileStorefrontPrivatePages); its other sinks are script elements",
      "apps/storefront/src/components/header/MobileTabBar.astro": "the phone tab bar's look: host token rules compiled on save from typed values (private-tab-bar.ts), served only through privatePagesCss, which refuses a look holding `<`",
      "apps/storefront/src/components/cart/CartPageLayout.astro": "the cart page's own parts (its rendered slots) in the theme's arrangement of host layouts (lib/private-pages/html.ts)",
      "apps/storefront/src/components/checkout/CheckoutPageLayout.astro": "the payment step's own parts (its rendered slots) in the theme's arrangement of host layouts (lib/private-pages/html.ts)",
      "apps/storefront/src/components/ThemeEditorMark.astro": "a page part's own markup (its rendered slot), with the theme editor's mark written on its outermost elements, only in a theme preview",
      "apps/storefront/src/components/apps/AppHeadTags.astro": "apps' JSON-LD, each string written by serializeSchemaJsonLd (serializeJsonLd escapes `<`) when the API read the app's head",
      "apps/storefront/src/components/icons/Icon.astro": "constant SVG glyphs",
      "apps/storefront/src/components/icons/StoreIcon.astro": "constant SVG glyphs (the merchant chooses one by name; his own picture is an <img>)",
      "apps/storefront/src/components/CoreFooter.astro": "constant SVG glyphs (socialGlyphMarkup)",
      "apps/storefront/src/lib/checkout/location-combobox.ts": "constant SVG icons",
      "apps/storefront/src/lib/checkout/place-sheet.ts": "constant SVG icons",
      "apps/storefront/src/components/RichContentPieces.astro": "writes renderRichHtml's pieces: SafeHtml cut only at the slots its product cards fill",
      "apps/storefront/src/components/conversation/conversation-live.ts": "HTML the storefront's own server rendered (Astro escapes every value), fetched from its own route",
      "apps/storefront/src/components/conversation/inbox-live.ts": "HTML the storefront's own server rendered (Astro escapes every value), fetched from its own route",
      "apps/admin-v2/src/components/ui/tiptap/kept-formatting.ts": "sanitizeHtml's output parsed into an inert document and only counted, never inserted",
      "apps/storefront/src/components/product/scripts/product-sheet.ts": "HTML the storefront's own server rendered (Astro escapes every value), fetched from its own route",
      "apps/storefront/src/components/cards/scripts/quick-add-card.ts": "the card's stepper (lib/cart/stepper.ts), every value escaped, and the button's own glyph put back",
      "apps/storefront/src/lib/catalog-paging.ts": "HTML the storefront's own server rendered (Astro escapes every value), fetched from its own route",
      "apps/storefront/src/lib/receipt-download-poll.ts": "HTML the storefront's own server rendered (Astro escapes every value), fetched from its own route",
      "apps/storefront/src/lib/theme-preview-bridge.ts": "HTML the storefront's own server rendered (Astro escapes every value), fetched from its own route (the theme editor's preview)",
      "apps/storefront/src/lib/theme-preview-embed.ts": "a script-free copy of the store's own page that the bridge kept in this browser, shown under a policy that runs no script but the page's own (by its hash)",
      "apps/storefront/src/components/conversation/OrderConversationPanel.astro": "code-built markup: every value it interpolates goes through escapeHtml",
      "apps/storefront/src/components/order/DigitalLineDelivery.astro": "code-built markup: every value it interpolates goes through escapeHtml",
      "apps/storefront/src/components/order/ReviewLineAction.astro": "code-built markup: every value it interpolates goes through escapeHtml",
      "apps/storefront/src/components/order/WarrantyLineInfo.astro": "code-built markup: every value it interpolates goes through escapeHtml",
      "apps/storefront/src/components/product/reviews/ProductReviews.astro": "code-built markup: every value it interpolates goes through escapeHtml",
      "apps/storefront/src/components/product/reviews/product-reviews.ts": "code-built markup: every value it interpolates goes through escapeHtml",
      "apps/storefront/src/components/product/reviews/review-cta.ts": "code-built markup: every value it interpolates goes through escapeHtml",
      "apps/storefront/src/lib/account-order-detail.ts": "code-built markup: every value it interpolates goes through escapeHtml",
      "apps/storefront/src/lib/cart/client.ts": "code-built markup: every value it interpolates goes through escapeHtml",
      "apps/storefront/src/pages/account/downloads.astro": "code-built markup: every value it interpolates goes through escapeHtml",
      "apps/storefront/src/pages/account/inbox/[id].astro": "code-built markup: every value it interpolates goes through escapeHtml",
      "apps/storefront/src/pages/account/inbox/index.astro": "code-built markup: every value it interpolates goes through escapeHtml",
      "apps/storefront/src/pages/account/reviews.astro": "code-built markup: every value it interpolates goes through escapeHtml",
      "apps/storefront/src/pages/order-success.astro": "code-built markup: every value it interpolates goes through escapeHtml",
      "apps/storefront/src/pages/products/[slug]/reviews.astro": "code-built markup: every value it interpolates goes through escapeHtml",
      "apps/storefront/src/pages/track-order.astro": "code-built markup: every value it interpolates goes through escapeHtml",
      "apps/storefront/src/pages/warranty-claims/[orderId]/[claimId].astro": "code-built markup: every value it interpolates goes through escapeHtml",
    },
    forbid: [htmlSinks()],
    sample: '<div class="prose" set:html={product.description} />',
  },
  {
    rule: "inline scripts and JSON-LD are serialized with serializeJsonForInlineScript, never raw JSON.stringify",
    why: "raw JSON.stringify lets merchant/product text close the <script> element (stored XSS)",
    paths: [storefront],
    extensions: [".astro"],
    forbid: [/set:html=\{[^}]*\bJSON\.stringify/, /\w*Json(?:Ld)?\s*=[^;]{0,200}?\bJSON\.stringify\(/],
    sample: "const productJsonLd = JSON.stringify(schema);",
  },
  {
    rule: "server-rendered script values use serializeJsonForInlineScript before template interpolation",
    why: "JSON quoting does not stop an HTML parser from closing a script element inside merchant-controlled text",
    paths: [storefront],
    allow: {
      "apps/storefront/src/gallery/navigation.mjs": "the dev-only script ID has a bounded alphanumeric validation with closing-tag regression coverage",
      "apps/storefront/src/lib/checkout/shipping-methods.ts": "JSON appears only in a private announcement deduplication key",
      "apps/storefront/src/lib/extensions/host.ts": "JSON appears only in a render-cache lookup key",
      "apps/storefront/src/lib/product-card-layout.ts": "JSON appears only in a layout-cache lookup key",
      "apps/storefront/src/store/cart.ts": "sorted JSON compares persisted cart state; it is never embedded in HTML or a script",
    },
    forbid: [/\$\{\s*JSON\.stringify\s*\(/],
    sample: 'return `window.config=${JSON.stringify(value)};`;',
  },
  {
    rule: "email shape checks use the linear shared text scanner, never unbounded overlapping regex classes",
    why: "an invalid address with many domain dots makes repeated domain and suffix classes backtrack quadratically; the shared scanner preserves each form's validation options",
    paths: [storefront, "apps/admin-v2/src", "apps/api/src", "packages/core/src", "packages/shared/src", "packages/plugin-sdk/src", "plugins"],
    forbid: [/\[[^\]\r\n]*\](?:\+|\*|\{\d+,\})@\[[^\]\r\n]*\](?:\+|\*|\{\d+,\})\\\./],
    sample: String.raw`const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;`,
  },
  {
    rule: "URL and pathname suffixes use the linear shared text scanner, never an unanchored repeated suffix regex",
    why: "a long run of slashes or dots before a final different character makes a suffix regex restart at every position; trimTrailingCharacter scans only the actual suffix",
    paths: ["apps/storefront/src", "apps/admin-v2/src", "apps/api/src", "packages/core/src", "packages/shared/src", "packages/plugin-sdk/src", "plugins"],
    forbid: [
      /\/\\[/.]\+\$\/[dgimsuvy]*/,
      /\/\^\\\/\+\|\\\/\+\$\/[dgimsuvy]*/,
    ],
    sample: String.raw`return pathname.replace(/\/+$/, "");`,
  },
  {
    rule: "a slug, handle or key is trimmed of its edge dashes or underscores with the shared scanner, never a repeated-character edge regex",
    why: "`replace(/^-+|-+$/g, \"\")` and `replace(/-+$/, \"\")` retry the trailing branch from every character of a long run that does not end the text (quadratic); trimCharacter and trimTrailingCharacter in packages/shared/src/text-scan.ts read the two ends once",
    paths: ["apps/storefront/src", "apps/admin-v2/src", "apps/api/src", "packages/core/src", "packages/shared/src", "packages/plugin-sdk/src", "plugins"],
    forbid: [
      /\/\^([-_])\+\|\1\+\$\/[dgimsuvy]*/,
      /\/\^\[[-_]\]\+\|\[[-_]\]\+\$\/[dgimsuvy]*/,
      /\/[-_]\+\$\/[dgimsuvy]*/,
    ],
    sample: String.raw`return name.replace(/^-+|-+$/g, "");`,
  },
  {
  rule: "merchant field values use the bounded shared pattern matcher, never a native whole-pattern constructor",
  why: "small merchant patterns can backtrack exponentially even on short values; the shared matcher bounds state expansion and total evaluated work",
  paths: [
    "packages/shared/src/custom-fields.ts",
    "packages/shared/src/plugins/objects.ts",
    "packages/shared/src/plugins/object-patterns.ts",
    "apps/admin-v2/src/components/admin/custom-fields/custom-field-draft.ts",
    "packages/plugin-sdk/src/testing.ts",
  ],
  forbid: [/\bRegExp\s*\(/],
  sample: 'const expression = new RegExp(pattern, "u");',
  },
  {
    rule: "template variable parsing trims names after matching a disjoint brace body",
    why: "leading and trailing whitespace repetitions overlap the unrestricted variable body, so an unterminated placeholder can backtrack cubically",
    paths: ["apps/storefront/src", "apps/admin-v2/src", "apps/api/src", "packages/core/src", "packages/shared/src", "packages/plugin-sdk/src", "plugins"],
    forbid: [/\\\{\\\{\\s\*\(\[\^\{\}\][+*]\??\)\\s\*/],
    sample: String.raw`const VARIABLE = /\{\{\s*([^{}]*?)\s*\}\}/g;`,
  },
  {
    rule: "unbounded filename, address and per-line whitespace suffixes use the linear shared text scanner",
    why: "mixed trailing character classes can restart at every character of a long interior run before failing; scan the suffix once",
    paths: ["packages/shared/src/digital.ts", "packages/shared/src/address-metadata.ts", "packages/core/src/modules/warranty/policies.ts"],
    forbid: [
      /\/\^\[\.\\s\]\+\|\[\.\\s\]\+\$\/[dgimsuvy]*/,
      /\/\^\[,\\-–\\s\]\+\|\[,\\-–\\s\]\+\$\/[dgimsuvy]*/,
      /\/\[ \\t\]\+\$\/[dgimsuvy]*m[dgimsuvy]*/,
    ],
    sample: String.raw`input.terms.replace(/[ \t]+$/gm, "");`,
  },
  {
    rule: "catalog feed diagnostics reuse the live feed's eligibility and row projection",
    why: "duplicated assignment, price, image and availability checks can mark an item ready even when the feed omits it",
    paths: ["packages/core/src/modules/catalog/feed-diagnostics.ts"],
    require: [/publicProductHasBuyerResolvableSku\s*\(/, /projectCatalogFeedRows\s*\(/],
    forbid: [/calculateCatalogFeedDiscountedAmount\s*\(/, /isPositiveCatalogFeedAmount\s*\(/],
    sample: "const ready = Boolean(variant.optionCombinationKey);",
  },
  {
    rule: "sensitive storefront forms (auth OTP, cart checkout, the payment page, product buyer inputs) submit with method=post",
    why: "phone, OTP, cart, discount, payment and buyer-input values must not enter URLs before hydration or without JavaScript",
    paths: [
      `${storefront}/components/AuthModal.tsx`,
      `${storefront}/pages/cart.astro`,
      `${storefront}/pages/pay/index.astro`,
      `${storefront}/components/product/ProductBuyerInputs.astro`,
      `${storefront}/components/conversation/ConversationReplyForm.astro`,
      `${storefront}/pages/account/inbox/index.astro`,
      `${storefront}/lib/account-downloads.ts`,
      // Gift-card codes (Wave B §11.1): checkout apply, balance check, save and reveal.
      `${storefront}/components/checkout/CheckoutPaymentStep.astro`,
      `${storefront}/pages/gift-card-balance.astro`,
      `${storefront}/pages/account/gift-cards.astro`,
    ],
    forbid: [/<form\b(?![^>]*\bmethod=["']post["'])/i],
    require: [/<form\b[^>]*\bmethod=["']post["']/i],
    sample: '<form action="/cart" class="x">',
  },
  {
    rule: "buyer forms (reviews, downloads and licence keys, gift cards, warranty claims) submit with method=post",
    why: "review text, gift-card codes, receipt-scoped actions and claim details must not enter URLs before hydration or without JavaScript",
    optionalPaths: true,
    paths: [
      // Reviews (B2)
      `${storefront}/components/order/ReviewLineAction.astro`,
      `${storefront}/components/order/review-line-action.ts`,
      `${storefront}/pages/account/reviews.astro`,
      `${storefront}/lib/account-reviews.ts`,
      `${storefront}/components/product/reviews`,
      // Digital goods (B3)
      `${storefront}/components/order/DigitalLineDelivery.astro`,
      `${storefront}/components/order/digital-line-delivery.ts`,
      `${storefront}/pages/account/downloads.astro`,
      // Gift cards (B4)
      `${storefront}/components/order/GiftCardLineDelivery.astro`,
      `${storefront}/components/order/gift-card-line-delivery.ts`,
      `${storefront}/pages/account/gift-cards.astro`,
      `${storefront}/pages/gift-card-balance.astro`,
      `${storefront}/pages/checkout.astro`,
      `${storefront}/components/checkout`,
      // Warranty (B5)
      `${storefront}/components/order/WarrantyLineInfo.astro`,
      `${storefront}/components/order/warranty-line-info.ts`,
      `${storefront}/pages/account/warranties.astro`,
      // The guest order lookup that leads to every receipt-scoped form above.
      `${storefront}/pages/track-order.astro`,
    ],
    forbid: [/<form\b(?![^>]*\bmethod=["']post["'])/i],
    sample: '<form action="/account/reviews" class="x">',
  },
  {
    rule: "storefront analytics, buyer event and Meta CAPI builders never read cart-line buyer inputs (properties)",
    why: "engraving text, notes and gift messages are buyer content; they must never reach pixels, tag managers or the Conversions API (Wave A P6)",
    paths: [
      `${storefront}/lib/analytics.ts`,
      `${storefront}/lib/tracking/meta-capi.ts`,
      `${storefront}/lib/buyer-events/lines.ts`,
      `${storefront}/lib/buyer-events/listing.ts`,
      `${storefront}/lib/buyer-events/pixels.ts`,
    ],
    forbid: [/\bproperties\b/],
    sample: "contents: items.map((item) => ({ id: item.id, properties: item.properties })),",
  },
  {
    rule: "the agent continuation page renders without the storefront Layout",
    why: "a bearer-bound continuation page must not load merchant analytics or third-party head/body scripts",
    paths: [`${storefront}/pages/agent/continue/[continuationId].astro`],
    forbid: [/layouts\/Layout(?:\.astro)?["']/],
    sample: 'import Layout from "@/layouts/Layout.astro";',
  },
  {
    rule: "agent credential, pairing, and OAuth-consent modules never log",
    why: "these handle PATs, pairing codes, device sign-ins and OAuth grants; any console call risks writing a bearer secret to logs",
    paths: [
      "apps/api/src/routes/admin/agent-access.ts",
      "apps/api/src/routes/agent-auth.ts",
      "apps/api/src/routes/app-sign-in.ts",
      "apps/api/src/routes/admin/app-sign-ins.ts",
      "apps/api/src/plugins/app-sign-in.ts",
      "packages/core/src/auth/app-sign-ins.ts",
      "apps/api/src/agent-access/pat.ts",
      "apps/api/src/agent-access/oauth-consent.ts",
      "packages/core/src/modules/agent-access/agent-access.service.ts",
    ],
    forbid: [/\bconsole\.\w+\s*\(/],
    sample: "console.log(token);",
  },
  {
    rule: "a person's dashboard sessions end through endStaffSignIns",
    why: "a device they signed in to an app acts as them: a place that deleted their sessions on its own would leave a lost phone signed in (packages/core/src/auth/app-sign-ins.ts)",
    paths: ["apps/api/src", "packages/core/src"],
    allow: { "packages/core/src/auth/app-sign-ins.ts": "endStaffSignIns itself" },
    forbid: [/\.delete\((?:sessionTable|session)\)\s*\.where\(\s*(?:and\(\s*)?eq\((?:sessionTable|session)\.userId,/],
    sample: "db.delete(sessionTable).where(and(\n  eq(sessionTable.userId, userId), ne(sessionTable.id, kept)))",
  },
  {
    rule: "admin shipment status routes never call the carrier status sync directly",
    why: "carrier sync mutates order status and stock; every status route must use checkAndSyncShipmentStatus (shipment-status-sync.ts)",
    paths: ["apps/api/src/routes/admin/orders-status.ts"],
    forbid: [/\b(?:checkShipmentStatus|updateOrderStatusFromShipment)\s*\(/],
    sample: "await updateOrderStatusFromShipment(db, shipment);",
  },
  {
    rule: "customer support requests and conversations never mutate payments, stock, delivery, or order status",
    why: "a buyer-submitted request or message is a record for staff review, never an automatic refund/cancel/restock (Wave A C5)",
    paths: [
      "packages/core/src/modules/orders/order-support-requests.ts",
      "packages/core/src/modules/conversations",
      // Warranty claims are records plus a thread (Wave B W5); remedies go
      // through returns, refunds or manual orders in their own domains.
      "packages/core/src/modules/warranty",
    ],
    forbid: [
      /from\s+["']\.\.\/(?:inventory|delivery|fulfillment|fulfilment|checkout)(?:\/|["'])/,
      /from\s+["']\.\.\/payments\/(?!refund-attempt-visibility["'])/,
      /\b(?:processRefund|createRefund|initiateSSLCommerzRefund|updateOrderStatus\w*|deductStock|reserveStock\w*|releaseReservedStock\w*|restoreDeductedStock|adjustStock|setStock)\s*\(/,
    ],
    sample: 'import { restoreDeductedStock } from "../inventory/restore";',
  },
  {
    rule: "warranty claims never write money, stock or order state (W5)",
    why: "a claim is a record plus a thread; a repair, replacement or refund goes through the order's own refund, return or manual-order flows (Wave B §5.2), so the warranty domain and its routes write only warranty and conversation rows",
    paths: [
      "packages/core/src/modules/warranty",
      "apps/api/src/routes/admin/warranty-claims.ts",
      "apps/api/src/routes/admin/orders/warranty-claims.ts",
      "apps/api/src/routes/customer-auth/warranties.ts",
      "apps/api/src/routes/storefront-orders/warranties.ts",
    ],
    forbid: [
      /\.(?:insert|update|delete)\(\s*(?:orders|orderItems|orderFulfillments|orderFulfillmentLines|payments|refunds\w*|productVariants|inventory\w*|stock\w*|giftCard\w*)\s*\)/,
      /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+[`"]?(?:orders|order_items|order_fulfillments|order_fulfillment_lines|payments|refunds|product_variants|inventory_\w+|gift_card\w*)\b/i,
      /\bfrom\s+["']@scalius\/core\/modules\/(?:payments|inventory|checkout|gift-cards|returns)(?:\/|["'])/,
    ],
    sample: "await db.update(orders).set({ status: \"refunded\" });",
  },
  {
    rule: "order_items.fulfilled_quantity moves only through the fulfilment ledger",
    why: "fulfilled_quantity is a trigger projection of active order_fulfillment_lines (Wave A F1); a direct update desynchronises it from the ledger",
    paths: ["apps/api/src", "packages/core/src"],
    forbid: [
      /\.set\(\s*\{[^}]*\bfulfilledQuantity\s*:/,
      /\bSET\s+[^;`]*\bfulfilled_quantity\s*=/i,
    ],
    sample: "await db.update(orderItems).set({ fulfilledQuantity: 3 }).where(eq(orderItems.id, id));",
  },
  {
    rule: "conversations never write customers or orders",
    why: "posting or starting a thread must not create or change a customer or an order contact; unverified contacts never change identity (Wave A C2)",
    paths: ["packages/core/src/modules/conversations"],
    forbid: [/\.(?:insert|update|delete)\(\s*(?:customers|orders|customerHistory)\s*\)/],
    sample: "await db.update(customers).set({ email });",
  },
  {
    rule: "review stats and gift-card balances move only through their trigger projections",
    why: "product_review_stats is a projection of published reviews (Wave B R3) and gift_cards.balance_minor of the append-only transaction ledger (G1); a direct write desynchronises them",
    paths: ["apps/api/src", "packages/core/src"],
    forbid: [
      /\.(?:insert|update|delete)\(\s*productReviewStats\s*\)/,
      /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+[`"]?product_review_stats\b/i,
      /\.set\(\s*\{[^}]*\bbalanceMinor\s*:/,
      /\bSET\s+[^;`]*\bbalance_minor\s*=/i,
    ],
    sample: "await db.update(productReviewStats).set({ reviewCount: 0 });",
  },
  {
    rule: "a storefront control names what it acts on in aria-label (namedActionLabel), never in a hidden span that starts with punctuation",
    why: "an off-screen sr-only span is a block of its own, so browsers named \"Add to cart<span class=sr-only>: Lamp</span>\" as \"Add to cart : Lamp\" (B15); apps/storefront/src/lib/action-label.ts builds the name once",
    paths: [storefront, "plugins/noor/src"],
    optionalPaths: ["plugins/noor/src"],
    forbid: [/class(?:Name)?="sr-only">\s*[:;]/],
    sample: '<a href="/x">View all<span class="sr-only">: New arrivals</span></a>',
  },
  {
    rule: "a fixed storefront layer takes its z-index from the one layering (--scalius-z-*), never a number of its own",
    why: "the consent banner (70) drew over the open city picker (50) and the buy bar, and a drawer set z-100 to win: theme-foundation.css orders content bars, header, menus, the consent banner, opened overlays and a blocking overlay once (RB5)",
    paths: [storefront],
    forbid: [/\bfixed\b[^"'`\n]*\bz-(?:\d+|\[\d+\])/, /\bz-(?:\d+|\[\d+\])\b[^"'`\n]*\bfixed\b/],
    sample: '<div class="fixed inset-0 z-50 bg-black/50"></div>',
  },
  {
    rule: "an import of types only is written `import type`, never `import { type X }`; language-format helpers come from checkout-language-format, not the catalogue",
    why: "`import { type CheckoutLanguageData }` compiles to a bare `import \"...\"` that still runs the module: the payment step downloaded the whole English checkout catalogue (11.5 KiB gzip) through one such type import",
    paths: [storefront, "packages/shared/src"],
    forbid: [
      // Every specifier is `type Name`; the repeated group begins with a comma, so no two splits of one text match.
      /^import \{\s*type\s+[A-Za-z_$][\w$]*(?:\s*,\s*type\s+[A-Za-z_$][\w$]*)*[\s,]*\} from /m,
      // The catalogue module re-exports these from checkout-language-format.ts: import them from there.
      /import \{[^}]*\b(?:checkoutLanguageBaseCode|formatCheckoutLanguageText)\b[^}]*\} from "(?:@scalius\/shared|\.)\/checkout-language"/,
    ],
    sample: 'import { type CheckoutLanguageData } from "@scalius/shared/checkout-language";',
  },
  {
    rule: "gift-card, digital-goods and review code never logs codes, keys or review text",
    why: "gift-card codes and licence keys are bearer value, and review text is buyer content; logs carry ids, last4 and masked contacts only (Wave B R6, D7, G6)",
    paths: [
      "packages/core/src/modules/gift-cards",
      "packages/core/src/modules/digital",
      "packages/core/src/modules/reviews",
      "apps/api/src/notification-content",
    ],
    forbid: [/\bconsole\.\w+\s*\([^)]*\b(?:code|codes|licenceKey|licenceKeys|keyPlaintext|plaintext|body|title)\b/],
    sample: 'console.warn("gift card redeem failed", code);',
  },
  {
    rule: "an outbound request URL never puts a secret into its query string (access_token, api_key, apikey, token, key) by interpolation, concatenation or searchParams",
    why: "a query string lands in provider and proxy access logs, error reports and traces; send the credential in an Authorization header (packages/core/src/integrations/meta/conversions-api.ts, whatsapp.ts). Rejected: a template literal `?key=${x}` / `&token=${x}`, a string concatenation `\"?access_token=\" + x`, and `url.searchParams.set/append(\"token\", x)`. A URL fragment (#token=) is never sent, so it is outside this check",
    paths: ["apps/api/src", "apps/admin-v2/src", storefront, "packages/core/src", "packages/shared/src", "packages/plugin-sdk/src", "packages/cli/src", "plugins"],
    optionalPaths: ["plugins", "packages/cli/src"],
    allow: {
      "packages/core/src/modules/customer-marketing/links.ts": "builds the signed ?token= confirm and unsubscribe links the platform emails to its own customers; each does one consent action for one customer and no outbound request carries it",
    },
    forbid: [
      /[?&](?:access_token|api_key|apikey|token|key)=\$\{/i,
      /[?&](?:access_token|api_key|apikey|token|key)=["'`]\s*\+/i,
      /\bsearchParams\s*\.\s*(?:set|append)\(\s*["'`](?:access_token|api_key|apikey|token|key)["'`]\s*,/i,
    ],
    sample: "const url = `https://graph.facebook.com/v1/${id}/events?access_token=${accessToken}`;",
  },
  {
    rule: "production code never calls the legacy multi-SKU stock helpers",
    why: "deductMultiple/releaseMultiple/restoreDeductedMultiple bypass the ledger-v2 stockVersion CAS batch",
    paths: ["apps/api/src", "packages/core/src"],
    forbid: [/(?<!function\s+)\b(?:deductMultiple|releaseMultiple|restoreDeductedMultiple)\s*\(/],
    sample: "await deductMultiple(db, items);",
  },
  {
    rule: "orders are never hard-deleted",
    why: "orders own payment, refund, and inventory audit history; they are archived, not deleted",
    paths: ["apps/api/src", "packages/core/src"],
    forbid: [/\.delete\(\s*orders\s*\)/, /\bDELETE\s+FROM\s+["`]?orders\b/i],
    sample: "await db.delete(orders).where(eq(orders.id, id));",
  },
  {
    rule: "core feature code is provider-neutral: no drizzle-orm/d1 or D1Database",
    why: "D1, Turso, and PostgreSQL share one Database client; D1-only code breaks the other providers",
    paths: ["packages/core/src"],
    forbid: [/["']drizzle-orm\/d1["']/, /\bD1Database\b/],
    sample: 'import { drizzle } from "drizzle-orm/d1";',
  },
  {
    rule: "SQL matches a value with containsText/startsWithText (@scalius/core/utils/text-match), never a LIKE or GLOB pattern built from it",
    why: "D1 refuses a LIKE/GLOB pattern over 50 bytes, bound values included: a 17-letter Bangla search or a long derived handle fails only on D1; a fixed literal pattern is fine",
    paths: ["apps/api/src", "packages/core/src", "plugins"],
    forbid: [/\b(?:LIKE|GLOB)\s+(?:\$\{|'%'\s*\|\|)/i, /\b(?:not)?(?:[iI]l|l)ike\(\s*[^,()]+,(?!\s*["'][^"'`$]*["']\s*\))/],
    sample: "conditions.push(like(products.name, `%${search}%`));",
  },
  {
    rule: "a lower()/trim() expression matched against a json_each() list reads bare values, never SELECT CAST(value AS TEXT)",
    why: "SQLite uses an expression index (lower(trim(email)), the SKU and barcode identities) for `expr IN (SELECT value FROM json_each(?))` but scans the table once the list is CAST: a customer import read every customer per chunk (store-transfer/customer-import.ts); json_each values of a string list are already TEXT on every provider",
    paths: ["apps/api/src", "packages/core/src", "packages/database/src"],
    forbid: [/\b(?:lower|trim|upper)\((?:[^()]|\([^()]*\))*\)\s*IN\s*\(\s*SELECT\s+CAST\(\s*value\s+AS\s+TEXT\s*\)/i],
    sample: "sql`lower(trim(${customers.email})) IN (SELECT CAST(value AS TEXT) FROM json_each(${emails}))`",
  },
  {
    rule: "an id list bound as one json_each() value beside a live-row filter writes the filter +deleted_at",
    why: "without planner statistics (D1 keeps none) SQLite estimates a json_each list as large and walks every live row on a deleted_at-led index (products_list_price_idx, customers_list_name_idx) instead of seeking the list; `+deleted_at IS NULL` keeps it a filter (collections.service.ts, customer-tags.ts). A list bound as parameters (inArray) is planned on its index already",
    paths: ["apps/api/src", "packages/core/src"],
    allow: Object.fromEntries([
      ["packages/core/src/modules/store-transfer/product-export.ts", "Its child lookups match the product id list on (product_id, deleted_at) indexes, which seek the list and the live filter together; the product page itself writes +deleted_at (import-lookup-plans.d1.test.ts)."],
      ["packages/core/src/modules/store-transfer/product-images.ts", "The variant image update leads with product_id = ? on (product_id, deleted_at), which seeks before the id list applies."],
      ["packages/core/src/modules/settings/site-settings.service.ts", "The live-row filter belongs to another read of the batch, which names one product by its id."],
      ["packages/core/src/modules/catalog/compare.ts", "The live-row filters are on the attributes and their groups, joined by id from the listed products' values."],
      ["packages/core/src/modules/product-admin/write.ts", "The live-row filter is the tax class subquery's, by id, beside the copied SKUs' id list."],
      ["packages/core/src/modules/attributes/attributes.service.ts", "Restoring attributes compares every live attribute (tens of rows) with the listed ones by name and slug."],
      ["packages/core/src/modules/delivery/zones.ts", "A store's active delivery methods (tens of rows), read whole for the pickup branch."],
    ]),
    forbid: [
      /(?:IN\s*\(\s*SELECT\s+(?:CAST\(\s*value\s+AS\s+TEXT\s*\)|value)\s+FROM\s+json_each\(|inJsonArray\()[^;]{0,300}?(?<![+\w])(?:isNull\(\s*\w+\.deletedAt\s*\)|\$\{\s*\w+\.deletedAt\s*\}\s+IS\s+NULL)/i,
      /(?<![+\w])(?:isNull\(\s*\w+\.deletedAt\s*\)|\$\{\s*\w+\.deletedAt\s*\}\s+IS\s+NULL)[^;]{0,300}?(?:IN\s*\(\s*SELECT\s+(?:CAST\(\s*value\s+AS\s+TEXT\s*\)|value)\s+FROM\s+json_each\(|inJsonArray\()/i,
    ],
    sample: "db.select().from(products).where(and(sql`${products.id} IN (SELECT value FROM json_each(${ids}))`, isNull(products.deletedAt)))",
  },
  {
    rule: "a JSON path in SQL is $.name(.name)*: no array index, no quoted or punctuated member",
    why: "PostgreSQL runs SQLite's JSON readers (json_extract, json_each, json_type, json_array_length) through scalius_compat.json_path_value, which takes '$.name' paths only: any other path compiles and then fails every call on PostgreSQL alone (a refund's settlement guard and the related-objects read did). Bind objects and read members by name, or walk an array with json_each and its key. PostgreSQL's json_set, json_insert, json_replace and json_remove take indexes and quoted members too, but code keeps one path form for reads and writes",
    paths: ["apps/api/src", "packages/core/src", "packages/database/src", "plugins"],
    forbid: [
      // A path literal (quoted, or a template, bound or inline) that starts with an index: '$[0]', `$[${i}]`.
      /(['"`])\$\[/,
      JSON_MEMBER_PATH_LITERAL,
    ],
    sample: "WHERE json_extract(seen.value, '$[0]') = ra.id",
  },
  {
    rule: "local dev tooling takes its ports from scripts/dev-ports.mjs, never a default port it spells out",
    why: "parallel stacks (agents, worktrees) run on other ports; a script that assumes :8787, :4322 or :4323 reaches another stack's API or rewrites the running stack's Platform origins back to the defaults, and every dashboard sign-in on it then fails as a cross-origin request. Take readDevPorts() (a stack starter) or readStackPorts() (a helper attaching to a running stack) and say `<api port>` in usage text",
    paths: [
      "scripts",
      "package.json",
      "apps/api/package.json",
      "apps/admin-v2/package.json",
      "apps/storefront/package.json",
      "apps/admin-v2/vite.config.ts",
      "apps/storefront/astro.config.mjs",
    ],
    extensions: [".mjs", ".js", ".ts", ".sh", ".json"],
    allow: {
      "scripts/dev-ports.mjs": "the one port source: it defines the defaults",
      "scripts/check-source-policies.mjs": "states this policy and its sample",
      "scripts/admin-perf-baseline.json": "generated: sizes in bytes, and one may be any number",
    },
    forbid: [/(?<![\w.])(?:8787|4322|4323)(?![\w.])/],
    sample: 'const apiBaseUrl = process.env.LOCAL_API_BASE_URL || "http://localhost:8787";',
  },
  {
    rule: "one character that is not a space is a name: a name or title takes nameSchema (@scalius/shared/name), or a minimum of 1",
    why: "a minimum of two or three letters refuses whole words: বই, চা, ঘি, TV",
    paths: ["apps/api/src", "apps/admin-v2/src", "packages/core/src", "packages/shared/src"],
    forbid: [/\b(?:name|title)(?:Schema)?\s*[:=]\s*z\s*\.string\(\)(?:\s*\.trim\(\))?\s*\.min\((?!1\b)/i],
    sample: "name: z.string().trim().min(3).max(100),",
  },
  {
    rule: "a local server listens on this computer alone; the network gets in only through `pnpm dev --open-to-network`",
    why: "an open dev store, with its test sign-ins, is in reach of everyone in the same network, and of the internet on a machine with a public address",
    paths: [
      "scripts",
      "package.json",
      "apps/api/package.json",
      "apps/admin-v2/package.json",
      "apps/storefront/package.json",
      "apps/storefront/scripts",
      "apps/admin-v2/vite.config.ts",
      "apps/storefront/astro.config.mjs",
    ],
    extensions: [".mjs", ".js", ".ts", ".sh", ".json"],
    allow: { "scripts/check-source-policies.mjs": "states this policy and its sample" },
    forbid: [/\b(?:astro|vite|wrangler) (?:dev|preview)\b[^\n]*--(?:host|ip)\b/, /\bhost: true\b/, /\b0\.0\.0\.0\b/],
    sample: '"dev": "astro dev --host",',
  },
  {
    rule: "request-scoped state never lives in known module globals",
    why: "Workers reuse isolates across requests and merchants; cached auth/clients/URLs leak between them",
    paths: [
      "packages/core/src/auth/auth.ts",
      "packages/core/src/auth/rbac/auto-seed.ts",
      "packages/core/src/auth/rbac/helpers.ts",
      "packages/core/src/integrations/firebase/admin.ts",
      "packages/core/src/integrations/storage.ts",
      "packages/core/src/integrations/email/provider.ts",
      "packages/core/src/modules/payments/gateways/stripe.ts",
    ],
    // `let` caches are caught by the mutable-module-variable check below.
    forbid: [/\bcachedEnvSignature\b|const permissionCache = new Map|\binitPublicMediaUrl\b|new InMemoryCache|const memCache/],
    sample: "const memCache = new Map();",
  },
  {
    rule: "a read decides whether the online store shows a product with publicProductBaseConditions or publicProductSql, never from the SKU condition by hand",
    why: "conditions written out by hand forgot the sales channel: a product the merchant took off the online store kept its sections, its reviews and its menu links",
    paths: ["packages/core/src", "apps/api/src"],
    allow: {
      "packages/core/src/modules/products/public-eligibility.ts": "the one definition",
      "packages/core/src/modules/products/catalog-projections.ts": "stores the same answer per product, with the channel beside it",
      "packages/core/src/modules/catalog/feed.ts": "a feed publishes to its own channel and says why a product is left out",
      "packages/core/src/modules/catalog/feed-diagnostics.ts": "the same, for the feed's report",
      "packages/core/src/modules/catalog/home-lists.ts": "its candidates come from the stored answer",
    },
    forbid: [/publicProductHasBuyerResolvableSku\b/],
    sample: "hasPage: sql<number>`${publicProductHasBuyerResolvableSku()}`,",
  },
  {
    rule: "API requests establish the async media presentation context",
    why: "the public media URL is per request; without the context it falls back to module state",
    paths: ["apps/api/src/runtime/base-app.ts"],
    require: [/withPublicMediaUrl\(\s*[\s\S]{1,120}?,\s*\(\) =>/],
    sample: "return next();",
  },
  {
    rule: "every call over the internet (a provider, a merchant's webhook endpoint, an app's egress, a release download, a media import) goes through providerFetch, which always sets a deadline; never a bare global fetch",
    why: "provider sends run after the response (cut off about 30 s later) or in the scheduled drains: a call with no deadline hangs until the invocation dies and its row waits out its lease, so an email or event is late by minutes (packages/core/src/integrations/provider-fetch.ts). Rejected: `fetch(` with an argument, and the global `fetch` handed on as a value (`= fetch`, `?? fetch`); a method named fetch and a binding's `.fetch(` pass",
    paths: ["apps/api/src", "packages/core/src"],
    allow: {
      "packages/core/src/integrations/provider-fetch.ts": "the helper itself",
      "apps/api/src/routes/admin/agent-access.ts": "browser script text the dashboard runs against its own origin",
    },
    forbid: [/(?<![.\w$])fetch\(\s*(?![\w$]+\s*\??:|\))/, /(?:[^=!<>]=|\?\?|\|\|)\s*fetch\s*[,;)]/],
    sample: 'const response = await fetch("https://api.resend.com/emails", { method: "POST" });',
  },
];

// ── HTML sinks (one self-contained block: the policy entry "every HTML sink" and this matcher) ──

const HTML_SINK = new RegExp([
  String.raw`set:html\s*=`,
  "dangerouslySetInnerHTML",
  String.raw`\.(?:inner|outer)HTML\s*=(?!=)`,
  String.raw`\[\s*["'\x60](?:inner|outer)HTML["'\x60]\s*\]`,
  String.raw`Reflect\.set\([^)]*["'\x60](?:inner|outer)HTML`,
  String.raw`insertAdjacentHTML\s*\(`,
  String.raw`\bredrawHtml\s*\(`,
  String.raw`setHTMLUnsafe\s*\(`,
  String.raw`createContextualFragment\s*\(`,
  String.raw`parseFromString\s*\(`,
  String.raw`\bsrcdoc\b`,
  String.raw`document\.write(?:ln)?\s*\(`,
  String.raw`\bas\s+SafeHtml\b`,
  String.raw`\.(?:setContent|insertContent|insertContentAt)\s*\(`,
].join("|"), "g");

/**
 * What a `<script>` element's `set:html` may take, true by construction:
 * (a) a script the storefront's Content-Security-Policy hashes: a name the
 *     file imports from the module INLINE_SCRIPT_POLICY imports it from, and
 *     that its storefrontInlineScripts() lists (a constant, or a call of a
 *     listed script builder), so "allowed here" and "allowed by the browser"
 *     are one list; or
 * (b) JSON written by serializeJsonForInlineScript (it escapes `<`), or a
 *     template whose every slot is such JSON.
 * Either may sit behind a `const` of the same file, a condition or `&&`, with
 * an empty value (`""`, `null`) as the other branch. A `<style>` element may
 * take only the theme's generated stylesheets (STYLE_SINK_EXPRESSIONS):
 * fonts, the theme's paint, and the styled sections' colours (`frameCss`, from
 * sectionFrameCss: #rrggbb colours, closed choices and numbers, never text).
 */
const INLINE_SCRIPT_POLICY = "apps/storefront/src/lib/inline-script-policy.ts";
const JSON_SERIALIZER = "serializeJsonForInlineScript";
const STYLE_SINK_EXPRESSIONS = new Set(["fonts.css", "paint.css", "frameCss"]);

/** A file's value imports: local name -> "<module's last path segment>#<exported name>". */
function importedNames(text) {
  const names = new Map();
  const moduleKey = (specifier) => specifier.split("/").pop().replace(/\.(?:[cm]?[jt]sx?)$/, "");
  for (const match of text.matchAll(/^import\s+(?!type\b)([\w$]+\s*,?\s*)?(?:\{([^}]*)\})?\s*from\s*["']([^"']+)["']/gm)) {
    const module = moduleKey(match[3]);
    if (match[1]?.replace(",", "").trim()) names.set(match[1].replace(",", "").trim(), `${module}#default`);
    for (const part of (match[2] ?? "").split(",")) {
      const [exported, local = exported] = part.replace(/^\s*type\s+/, "").trim().split(/\s+as\s+/);
      if (exported && !/^type\s/.test(part.trim())) names.set(local, `${module}#${exported}`);
    }
  }
  return names;
}

/** The scripts the storefront's policy hashes: "<module>#<name>" -> whether the list calls it (a builder). */
const hashedInlineScripts = (() => {
  let cached = null;
  return () => {
    if (cached) return cached;
    const text = readFileSync(resolve(root, INLINE_SCRIPT_POLICY), "utf8");
    const source = ts.createSourceFile(INLINE_SCRIPT_POLICY, text, ts.ScriptTarget.Latest, true);
    const list = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "storefrontInlineScripts");
    if (!list?.body) throw new Error(`${INLINE_SCRIPT_POLICY} no longer declares storefrontInlineScripts()`);
    const imported = importedNames(text);
    cached = new Map();
    const visit = (node) => {
      if (ts.isIdentifier(node) && imported.has(node.text)) {
        cached.set(imported.get(node.text), ts.isCallExpression(node.parent) && node.parent.expression === node);
      }
      ts.forEachChild(node, visit);
    };
    visit(list.body);
    return cached;
  };
})();

/** The initializer of `const name = …` in the text, or null. */
function constInitializer(text, name) {
  const match = new RegExp(String.raw`(?:^|[^.\w$])const\s+${escapeRegExp(name)}\s*=`).exec(text);
  if (!match) return null;
  const statement = ts.createSourceFile("binding.ts", `const binding =${text.slice(match.index + match[0].length)}`, ts.ScriptTarget.Latest, true).statements[0];
  return statement && ts.isVariableStatement(statement) ? statement.declarationList.declarations[0]?.initializer ?? null : null;
}

/** Whether a script element's content expression is a hashed inline script (kind "script") or escaped JSON (both kinds). */
function scriptContentAllowed(node, text, kind = "script", depth = 0) {
  if (!node || depth > 4) return false;
  while (ts.isParenthesizedExpression(node)) node = node.expression;
  const again = (next, nextKind = kind) => scriptContentAllowed(next, text, nextKind, depth + 1);
  if (node.kind === ts.SyntaxKind.NullKeyword || node.kind === ts.SyntaxKind.FalseKeyword) return true;
  if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === "") return true;
  if (ts.isConditionalExpression(node)) return again(node.whenTrue) && again(node.whenFalse);
  if (ts.isBinaryExpression(node)) {
    const operator = node.operatorToken.kind;
    if (operator === ts.SyntaxKind.AmpersandAmpersandToken) return again(node.right);
    if (operator === ts.SyntaxKind.BarBarToken || operator === ts.SyntaxKind.QuestionQuestionToken) return again(node.left) && again(node.right);
    return false;
  }
  if (ts.isTemplateExpression(node)) return node.templateSpans.every((span) => again(span.expression, "json"));
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
    if (node.expression.text === JSON_SERIALIZER) return true;
    return kind === "script" && hashedInlineScripts().get(importedNames(text).get(node.expression.text)) === true;
  }
  if (ts.isIdentifier(node)) {
    if (node.text === "undefined") return true;
    const imported = importedNames(text).get(node.text);
    if (imported) return kind === "script" && hashedInlineScripts().get(imported) === false;
    return again(constInitializer(text, node.text));
  }
  return false;
}

function sinkContentAllowed(element, expression, text) {
  if (element === "style") return STYLE_SINK_EXPRESSIONS.has(expression.trim());
  const statement = ts.createSourceFile("sink.ts", `(${expression})`, ts.ScriptTarget.Latest, true).statements[0];
  return Boolean(statement && ts.isExpressionStatement(statement) && scriptContentAllowed(statement.expression, text));
}

/** The `{…}` expression starting at `open` (balanced braces), or "" when there is none. */
function braceExpression(text, open) {
  if (text[open] !== "{") return "";
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === "{") depth += 1;
    else if (text[index] === "}" && --depth === 0) return text.slice(open + 1, index);
  }
  return "";
}

/** The element whose start tag holds `at`: the nearest `<name` before it with no open quote between them. */
function enclosingElement(text, at) {
  const from = Math.max(0, at - 4_000);
  for (let index = text.lastIndexOf("<", at); index >= from; index = text.lastIndexOf("<", index - 1)) {
    const name = /^<([A-Za-z][\w.:-]*)/.exec(text.slice(index, index + 64))?.[1];
    if (!name) continue;
    const between = text.slice(index, at).replace(/\{[^{}]*\}/g, "");
    if ((between.split('"').length - 1) % 2 === 0 && (between.split("'").length - 1) % 2 === 0) return name.toLowerCase();
  }
  return null;
}

/**
 * The HTML sinks in a file's text that are not fed by sanitizeHtml's
 * SafeHtml. Each is reported as a short excerpt, unless it is
 * - `dangerouslySetInnerHTML={innerHtml(…)}` with no cast (the helper's type
 *   refuses `any` too);
 * - TipTap content given `sanitizeHtml(…)`, or a node object (`{ type: … }`);
 * - `set:html` on a `<script>` or `<style>` element taking an allowed
 *   expression (sinkContentAllowed).
 * Every other `set:html`, `innerHTML`/`outerHTML` assignment or index,
 * `insertAdjacentHTML`, `setHTMLUnsafe`, `createContextualFragment`,
 * `parseFromString`, `srcdoc`, `document.write` and `as SafeHtml` is a sink
 * its file must be listed for.
 */
export function unsafeHtmlSinks(text) {
  const unsafe = [];
  for (const match of text.matchAll(HTML_SINK)) {
    const at = match.index;
    const rest = text.slice(at + match[0].length);
    if (match[0].startsWith("set:html")) {
      const element = enclosingElement(text, at);
      if ((element === "script" || element === "style") && sinkContentAllowed(element, braceExpression(rest, rest.search(/\S/)), text)) continue;
    } else if (match[0] === "dangerouslySetInnerHTML") {
      const call = /^\s*=\s*\{\s*innerHtml\(/.exec(rest);
      if (call && !/\bas\s/.test(braceExpression(rest, rest.indexOf("{")))) continue;
    } else if (/^\.(?:setContent|insertContent|insertContentAt)/.test(match[0])) {
      if (/^\s*(?:sanitizeHtml\(|\{)/.test(rest)) continue;
    }
    unsafe.push(text.slice(at, at + 80).split("\n")[0]);
  }
  return unsafe;
}

function htmlSinks() {
  return {
    test: (text) => unsafeHtmlSinks(text).length > 0,
    toString: () => "an HTML sink not fed by sanitizeHtml's SafeHtml (unsafeHtmlSinks)",
  };
}

/**
 * What the API's process keeps from one request to the next, by file and name: what each entry is kept under, and so
 * why no request reads another's answer. Memory saves work; it never decides.
 */
export const PROCESS_MEMORY = {
  "apps/api/src/agent-access/mcp/areas.ts": { bySurface: "surface: worked out from the operations this release has" },
  "apps/api/src/agent-access/mcp/search.ts": { indexes: "surface: the same" },
  "apps/api/src/agent-access/mcp/trace.ts": { groupCache: "phase name in this release's code" },
  "apps/api/src/agent-access/mcp/untrusted.ts": { pathsByOperation: "operation id: its schema in this release" },
  "apps/api/src/agent-access/route-validation.ts": { routesById: "operation id: its route in this release", routesByPath: "the same, by path", probes: "the same: a router of one route" },
  "apps/api/src/plugins/checkout-functions.ts": { offerBackoff: "Worker version, app and its installation's revision, for a minute" },
  "apps/api/src/plugins/host.ts": { recentNotices: "Worker version, app and the notice's words: whether to look in the app's log, which decides" },
  "apps/api/src/plugins/protected-response.ts": {
    pathsByOperation: "operation id: its schema in this release",
    projectorsByOperation: "the same",
    appOwnedPathsByOperation: "the same",
    loggedUndeclared: "operation and field: whether the Worker's log has said so",
  },
  "apps/api/src/runtime/route-limits.ts": { resolved: "method and path of a route in this release" },
  "apps/api/src/runtime/route-table.ts": { EXACT: "path of a route in this release" },
  "packages/core/src/auth/rbac/page-permissions.ts": { EXACT: "path of a dashboard page in this release" },
  "packages/core/src/modules/objects/slots.ts": { seen: "Worker version and type: a first guess that the write's own guard proves" },
  "packages/database/src/read-observer.ts": { TABLE_MEMO: "a statement's text: the tables it names" },
};

/**
 * Worker isolates are shared across requests: no `let`/`var` at module scope, and no empty Map or Set to fill there
 * unless `memory` names it. A WeakMap goes with the request it is kept under.
 */
export function processMemoryViolations(files, memory = PROCESS_MEMORY) {
  const violations = [];
  for (const { name, text } of files) {
    const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
    const known = new Set(Object.keys(memory[name] ?? {}));
    for (const statement of source.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        const variable = declaration.name.getText(source);
        if (!(statement.declarationList.flags & ts.NodeFlags.Const)) violations.push(`${name}: mutable module variable ${JSON.stringify(variable)}`);
        const value = declaration.initializer;
        if (!value || !ts.isNewExpression(value) || !/^(?:Map|Set)$/.test(value.expression.getText(source)) || value.arguments?.length || /^Readonly(?:Map|Set)\b/.test(declaration.type?.getText(source) ?? "")) continue;
        if (!known.delete(variable)) violations.push(`${name}: ${variable} outlives the request that fills it: keep it in the request, or say in PROCESS_MEMORY what it is kept under`);
      }
    }
    for (const gone of known) violations.push(`${name}: ${gone} is in PROCESS_MEMORY but not in the file`);
  }
  return violations;
}

function collectProcessMemoryViolations() {
  const files = ["apps/api/src", "packages/core/src", "packages/database/src"]
    .flatMap((path) => codeFiles(path, new Set([".ts", ".tsx"])))
    .filter((file) => !/\/testing\/|\.(?:gen|fixture|scenario|testing)\.tsx?$/.test(file))
    .map((file) => ({ name: relative(root, file), text: readFileSync(file, "utf8") }));
  return [
    ...processMemoryViolations(files),
    ...Object.keys(PROCESS_MEMORY).filter((name) => !files.some((file) => file.name === name)).map((name) => `${name}: listed in PROCESS_MEMORY but gone`),
  ];
}

// ---------------------------------------------------------------------------
// Test mocks of internal modules keep the module's other exports
// ---------------------------------------------------------------------------

/** A module of this repository (relative, an app alias or a workspace package), not a third-party one. */
const INTERNAL_MODULE = /^(?:\.|@\/|~\/|@scalius\/|#)/;
const MOCK_TEST_ROOTS = ["apps", "packages", "plugins", "scripts", "tests", "internal", "rules"];

/**
 * I/O boundaries a test replaces whole on purpose: every export performs a
 * request or reaches a provider, so a spread of the real module would turn an
 * unlisted call into a real request instead of a loud "not a function".
 */
export const WHOLE_MOCK_BOUNDARIES = Object.freeze([
  [/^@scalius\/api-client\/sdk$/, "the generated API client: each export is an HTTP request"],
  [/^~\/lib\/api(?:-query-options|-mutations)?(?:\/|$)/, "the dashboard's API layer over that client"],
  [/^@\/lib\/api(?:\/(?!runtime$)|$)/, "the storefront's API transport and reads"],
  [/^@\/lib\/cart\/browser-api$/, "the storefront cart's API calls"],
  [/(?:^|\/)integrations\/(?:email|sms|firebase|storage)(?:\/|$)/, "an external provider"],
  [/^@scalius\/database\/client$/, "the database connection"],
]);

/**
 * `vi.mock("<internal module>", () => ({ ... }))` replaces the whole module:
 * every export the factory does not list is undefined, so the test breaks
 * (or, worse, passes on a path it never meant) as soon as the module gains an
 * export its importer uses. Spread the real module first
 * (`async (importOriginal) => ({ ...(await importOriginal()), ... })`), or say
 * why the whole module must go on the line before: `// whole-module mock: <reason>`.
 */
export function wholeModuleMockViolations(files) {
  const violations = [];
  for (const { name, text } of files) {
    if (!/vi\.(?:mock|doMock)\(/.test(text)) continue;
    const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, name.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && node.expression.expression.getText(source) === "vi" && ["mock", "doMock"].includes(node.expression.name.text)) {
        const [specifier, factory] = node.arguments;
        if (specifier && ts.isStringLiteralLike(specifier) && INTERNAL_MODULE.test(specifier.text)
          && !WHOLE_MOCK_BOUNDARIES.some(([pattern]) => pattern.test(specifier.text))
          && factory && (ts.isArrowFunction(factory) || ts.isFunctionExpression(factory)) && factory.parameters.length === 0) {
          const start = node.getStart(source);
          const lineStart = text.lastIndexOf("\n", start - 1);
          const previousLine = text.slice(text.lastIndexOf("\n", lineStart - 1) + 1, Math.max(lineStart, 0));
          if (!/\/\/\s*whole-module mock: \S/.test(previousLine)) {
            violations.push(`${name}:${source.getLineAndCharacterOfPosition(start).line + 1}: vi.${node.expression.name.text}("${specifier.text}") replaces the whole module`);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return violations;
}

/** A listed file's text, or nothing when it vanished after the listing (a concurrent build's temporary file). */
function readSource(file) {
  try {
    return [{ name: relative(root, file), text: readFileSync(file, "utf8") }];
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

function testSourceFiles(path) {
  const absolute = resolve(root, path);
  if (!existsSync(absolute)) return [];
  return readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
    if (["node_modules", "dist", ".astro", ".wrangler", ".turbo"].includes(entry.name) || BUILD_STAGING.test(entry.name)) return [];
    const child = resolve(absolute, entry.name);
    if (entry.isDirectory()) return testSourceFiles(child);
    return /\.(?:[cm]?[jt]sx?)$/.test(entry.name) && !entry.name.endsWith(".d.ts") ? [child] : [];
  });
}

/** Every source file under the test roots, read once per check run. */
let testSourcesRead;
function testSources() {
  testSourcesRead ??= MOCK_TEST_ROOTS.flatMap(testSourceFiles).flatMap(readSource);
  return testSourcesRead;
}

function collectWholeModuleMockViolations() {
  return wholeModuleMockViolations(testSources());
}

/**
 * Vitest's on-disk module cache (`fsModuleCache`, vitest.config.ts) refuses to cache a module
 * whose text holds the literal `import.meta.glob(`, since its file list depends on other
 * files. A typed call (`glob<T>(`) or a space before the parenthesis escapes that check, and
 * the module was served from the cache with the file list of the run that wrote it (a test
 * missed files added since). Call it untyped and cast the result.
 */
export function typedGlobViolations(files) {
  const violations = [];
  for (const { name, text } of files) {
    if (!/import\.meta\.glob(?!\()/.test(text)) continue;
    const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, /\.[jt]sx$/.test(name) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "glob"
        && ts.isMetaProperty(node.expression.expression) && node.expression.expression.keywordToken === ts.SyntaxKind.ImportKeyword
        && text[node.expression.getEnd()] !== "(") {
        const start = node.getStart(source);
        violations.push(`${name}:${source.getLineAndCharacterOfPosition(start).line + 1}: ${text.slice(start, start + 30).split("\n")[0]}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return violations;
}

function collectTypedGlobViolations() {
  return typedGlobViolations(testSources());
}

// ---------------------------------------------------------------------------
// Tests bound counted work or growth, never milliseconds
// ---------------------------------------------------------------------------

const CLOCK_READ = /^(?:performance\.now|Date\.now|process\.hrtime(?:\.bigint)?|process\.cpuUsage)$/;

/**
 * `expect(<elapsed>).toBeLessThan(n)` on a clock difference (performance.now(), Date.now(),
 * process.hrtime, process.cpuUsage) measures the host, not the code: it fails on a loaded runner and
 * passes a regression on a fast one. Count the work (statements, rows, iterations) or bound its
 * growth (scripts/test-growth.mjs). A difference is followed through the names, arrays and local
 * functions that carry it; dividing by another measurement (a ratio) passes, and so does a file on
 * fake timers, where the clock is the test's own. A real-timer deadline (an abort, a timeout or a wait
 * that must end long before the alternative would) says so on the line before:
 * `// deadline: <what it would wait for otherwise>`.
 */
export function wallClockBoundViolations(files) {
  const violations = [];
  for (const { name, text } of files) {
    if (!/\.test\.[cm]?[jt]sx?$/.test(name) || !/toBeLessThan/.test(text) || /useFakeTimers/.test(text)) continue;
    if (!/performance\.now|Date\.now|process\.hrtime|process\.cpuUsage/.test(text)) continue;
    const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, /\.[jt]sx$/.test(name) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const clocks = new Set();
    const elapsed = new Set();
    const strip = (node) => {
      while (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) node = node.expression;
      return node;
    };
    const clockRead = (node) => ts.isCallExpression(node) && CLOCK_READ.test(node.expression.getText(source));
    // A value read from the clock: a clock call anywhere in it, or a name holding one.
    const timeValued = (node) => {
      let found = false;
      const visit = (child) => {
        if (found || ts.isFunctionLike(child)) return;
        if (clockRead(child) || (ts.isIdentifier(child) && (clocks.has(child.text) || elapsed.has(child.text)))) found = true;
        else ts.forEachChild(child, visit);
      };
      visit(node);
      return found;
    };
    const isElapsed = (raw) => {
      const node = strip(raw);
      if (ts.isIdentifier(node)) return elapsed.has(node.text);
      if (ts.isPropertyAccessExpression(node)) return elapsed.has(`.${node.name.text}`);
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.MinusToken) return (timeValued(node.left) && timeValued(node.right)) || isElapsed(node.left);
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.SlashToken) return isElapsed(node.left) && !timeValued(node.right);
      if (ts.isBinaryExpression(node) && [ts.SyntaxKind.PlusToken, ts.SyntaxKind.AsteriskToken].includes(node.operatorToken.kind)) return isElapsed(node.left) || isElapsed(node.right);
      // process.cpuUsage(previous) and process.hrtime(previous) return a difference.
      if (clockRead(node) && node.arguments.length > 0 && /hrtime|cpuUsage/.test(node.expression.getText(source))) return true;
      // A wrapper of a difference (Math.min, Number, a median) is a difference.
      if (ts.isCallExpression(node) && node.arguments.some(isElapsed)) return true;
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) return elapsed.has(`${node.expression.text}()`);
      if (ts.isElementAccessExpression(node) && ts.isIdentifier(strip(node.expression))) return elapsed.has(`${strip(node.expression).text}[]`);
      return false;
    };
    // Propagate until stable: names, arrays (`.push`, literals, `for of`) and local functions that return a difference.
    for (let changed = true; changed;) {
      changed = false;
      const add = (set, key) => { if (!set.has(key)) { set.add(key); changed = true; } };
      const visit = (node) => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
          const init = strip(node.initializer);
          if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
            const returns = [];
            if (ts.isArrowFunction(init) && !ts.isBlock(init.body)) returns.push(init.body);
            const collect = (child) => { if (ts.isReturnStatement(child) && child.expression) returns.push(child.expression); else if (!ts.isFunctionLike(child)) ts.forEachChild(child, collect); };
            if (ts.isBlock(init.body)) ts.forEachChild(init.body, collect);
            if (returns.some(isElapsed)) add(elapsed, `${node.name.text}()`);
          } else if (isElapsed(init)) add(elapsed, node.name.text);
          else if (ts.isArrayLiteralExpression(init) && init.elements.some(isElapsed)) add(elapsed, `${node.name.text}[]`);
          else if (clockRead(init) || (ts.isCallExpression(init) && init.arguments.length === 1 && clockRead(strip(init.arguments[0])))) add(clocks, node.name.text);
        }
        if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer && isElapsed(node.initializer)) {
          for (const element of node.name.elements) if (ts.isIdentifier(element.name)) add(elapsed, element.name.text);
        }
        if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) && isElapsed(node.initializer)) add(elapsed, `.${node.name.text}`);
        if (ts.isShorthandPropertyAssignment(node) && elapsed.has(node.name.text)) add(elapsed, `.${node.name.text}`);
        if (ts.isFunctionDeclaration(node) && node.name && node.body) {
          const returns = [];
          const collect = (child) => { if (ts.isReturnStatement(child) && child.expression) returns.push(child.expression); else if (!ts.isFunctionLike(child)) ts.forEachChild(child, collect); };
          ts.forEachChild(node.body, collect);
          if (returns.some(isElapsed)) add(elapsed, `${node.name.text}()`);
        }
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "push"
          && ts.isIdentifier(node.expression.expression) && node.arguments.some(isElapsed)) add(elapsed, `${node.expression.expression.text}[]`);
        if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer) && ts.isIdentifier(node.initializer.declarations[0]?.name)
          && ts.isIdentifier(strip(node.expression)) && elapsed.has(`${strip(node.expression).text}[]`)) add(elapsed, node.initializer.declarations[0].name.text);
        if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
          if (isElapsed(node.right)) add(elapsed, node.left.text);
          else if (clockRead(strip(node.right))) add(clocks, node.left.text);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    const visit = (node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && /^toBeLessThan(?:OrEqual)?$/.test(node.expression.name.text)) {
        let subject = node.expression.expression;
        while (ts.isPropertyAccessExpression(subject)) subject = subject.expression;
        if (ts.isCallExpression(subject) && /^expect(?:\.soft)?$/.test(subject.expression.getText(source)) && subject.arguments[0]
          && isElapsed(subject.arguments[0]) && !(node.arguments[0] && (isElapsed(node.arguments[0]) || timeValued(node.arguments[0])))) {
          const start = node.getStart(source);
          const line = source.getLineAndCharacterOfPosition(start).line;
          const lines = text.split("\n");
          if (/^\s*\/\/ deadline: \S/.test(lines[line - 1] ?? "") || /\/\/ deadline: \S/.test(lines[line])) return;
          violations.push(`${name}:${source.getLineAndCharacterOfPosition(start).line + 1}: ${text.slice(start, start + 70).split("\n")[0]}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return violations;
}

function collectWallClockBoundViolations() {
  return wallClockBoundViolations(testSources());
}

// ---------------------------------------------------------------------------
// How a customer signs in has one writer
// ---------------------------------------------------------------------------

/** The one module that writes how a customer signs in. */
export const SIGN_IN_WRITER = "packages/core/src/modules/customers/sign-in-writes.ts";
const SIGN_IN_WRITE_ROOTS = ["apps/api/src", "packages/core/src", "packages/database/src"];
/**
 * The other files that may update or delete `customers` rows, each with why. They write
 * literal objects whose keys this check reads; none may set a column of how a customer
 * signs in. Every insert of a customer goes through the writer (`insertCustomer`).
 */
export const CUSTOMER_UPDATE_ALLOW = {
  "packages/core/src/modules/customers/customer-auth.service.ts": "the buyer's own name and WhatsApp number on their profile",
  "packages/core/src/modules/customers/customer-identity.ts": "retires the guest records a proven contact merges into an account",
  "packages/core/src/modules/customers/customers.service.ts": "restores a trashed customer and deletes one with no orders for good",
  "packages/core/src/modules/orders/commit-order.ts": "the time a customer last changed, when an order is placed",
};
/** Test-only seeders that write customers straight into a test database, each with why. */
export const SIGN_IN_TEST_SEEDERS = {
  "apps/api/src/routes/__tests__/conversation-harness.ts": "seeds a test database for the conversation route tests",
  "packages/core/src/modules/analytics/reports/agreement.history.ts": "removes customers from a test database for the reports' agreement tests",
  "packages/core/src/modules/analytics/reports/reports.fixture.ts": "seeds a test database for the report metric tests",
  "packages/core/src/modules/analytics/reports/reports.scale-store.ts": "bulk-loads a test database for the report scale run",
};
/** Columns of how a customer signs in, as drizzle keys and as SQL names. */
const SIGN_IN_KEYS = new Set(["phone", "email", "phoneVerifiedAt", "emailVerifiedAt", "signInRecovery", "signInRecoveryAt", "signInVersion"]);
const SIGN_IN_SQL_COLUMN = /\b(?:phone|email|phone_verified_at|email_verified_at|sign_in_recovery|sign_in_recovery_at|sign_in_version)\b/i;
const TABLES = new Set(["customers", "customerIdentities"]);
const WRITE_HEAD = String.raw`\b(?:UPDATE|INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|DELETE\s+FROM)\s+`;

/**
 * Writes of how a customer signs in outside its one writer, fail-closed:
 * - any insert of `customers` and any write of `customer_identities` (the table object by any
 *   name: an import alias, a namespace member such as `schema.customers`);
 * - an update or delete of `customers` outside the listed files; in a listed file, an update
 *   that is not `.set({ ... })` with plain keys (no spread, no computed key) that name no
 *   sign-in column;
 * - raw SQL that writes `customers` or `customer_identities`, by name or as a `${table}`
 *   placeholder; in a listed file, raw SQL may write `customers` only without naming a
 *   sign-in column.
 */
export function signInWriteViolations(files, allow = CUSTOMER_UPDATE_ALLOW) {
  const violations = [];
  for (const { name, text } of files) {
    if (name === SIGN_IN_WRITER || Object.hasOwn(SIGN_IN_TEST_SEEDERS, name)) continue;
    const listed = Object.hasOwn(allow, name);
    const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, name.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const at = (node) => `${name}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`;
    // Local names of the two tables: `customers`, `customerIdentities`, their import aliases.
    const aliases = new Map([["customers", "customers"], ["customerIdentities", "customerIdentities"]]);
    for (const statement of source.statements) {
      const bindings = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings : undefined;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          const imported = (element.propertyName ?? element.name).text;
          if (TABLES.has(imported)) aliases.set(element.name.text, imported);
        }
      }
    }
    /** The table an expression names: a local name or alias, or any `<x>.customers` member. */
    const tableOf = (node) => {
      if (!node) return null;
      if (ts.isIdentifier(node)) return aliases.get(node.text) ?? null;
      if (ts.isPropertyAccessExpression(node) && TABLES.has(node.name.text)) return node.name.text;
      if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && TABLES.has(node.argumentExpression.text)) return node.argumentExpression.text;
      return null;
    };
    const keyName = (property) => {
      if (!property.name) return null;
      if (ts.isComputedPropertyName(property.name)) return undefined;
      return ts.isStringLiteralLike(property.name) || ts.isIdentifier(property.name) || ts.isNumericLiteral(property.name) ? property.name.text : undefined;
    };
    const checkSet = (node, argument) => {
      if (!argument || !ts.isObjectLiteralExpression(argument)) {
        violations.push(`${at(node)}: an update of customers takes a value whose columns can't be read; use ${SIGN_IN_WRITER}`);
        return;
      }
      for (const property of argument.properties) {
        const key = ts.isSpreadAssignment(property) ? undefined : keyName(property);
        if (key === undefined) violations.push(`${at(property)}: an update of customers spreads a value or computes a key; use ${SIGN_IN_WRITER}`);
        else if (key !== null && SIGN_IN_KEYS.has(key)) violations.push(`${at(property)}: an update of customers writes ${key}; only ${SIGN_IN_WRITER} does`);
      }
    };
    const visit = (node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && ["insert", "update", "delete"].includes(node.expression.name.text) && node.arguments.length === 1) {
        const table = tableOf(node.arguments[0]);
        const method = node.expression.name.text;
        if (table === "customerIdentities") violations.push(`${at(node)}: ${method} of customer_identities outside ${SIGN_IN_WRITER}`);
        else if (table === "customers" && method === "insert") violations.push(`${at(node)}: inserts a customer; use insertCustomer (${SIGN_IN_WRITER})`);
        else if (table === "customers" && !listed) violations.push(`${at(node)}: ${method}s customers outside ${SIGN_IN_WRITER}; list the file with a reason in CUSTOMER_UPDATE_ALLOW if it writes no sign-in column`);
        else if (table === "customers" && method === "update") {
          const parent = node.parent;
          if (parent && ts.isPropertyAccessExpression(parent) && parent.name.text === "set" && ts.isCallExpression(parent.parent)) checkSet(parent.parent, parent.parent.arguments[0]);
          else violations.push(`${at(node)}: an update of customers that is not followed by .set({ ... }) can't be read; use ${SIGN_IN_WRITER}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    // Raw SQL, by table name or as a ${table} placeholder of a sql template.
    for (const match of text.matchAll(new RegExp(`${WRITE_HEAD}\\$\\{\\s*([\\w.]+)\\s*\\}`, "gi"))) {
      const local = match[1].split(".").at(-1);
      const table = aliases.get(local) ?? (match[1].includes(".") && TABLES.has(local) ? local : null);
      if (table) violations.push(`${name}: raw SQL writes ${table} (${match[0].replace(/\s+/g, " ")}); use ${SIGN_IN_WRITER}`);
    }
    for (const match of text.matchAll(new RegExp(`${WRITE_HEAD}[\`"']?(customers|customer_identities)\\b[\`"']?([^;\`]*)`, "gi"))) {
      const [, table, rest] = match;
      if (table.toLowerCase() === "customer_identities" || !listed || /^\s*\(/.test(rest) || SIGN_IN_SQL_COLUMN.test(rest)) {
        violations.push(`${name}: raw SQL writes ${table} (${match[0].slice(0, 60).replace(/\s+/g, " ")}); use ${SIGN_IN_WRITER}`);
      }
    }
  }
  return violations;
}

/** Why a file may give a followed row another time than the database's. */
const FOLLOWED_TIME_ALLOW = {
  "packages/core/src/modules/orders/unplaced.ts": "an ended order's row among the abandoned checkouts keeps the order's own time: its hour of idleness counts from there",
};

/** The tables whose rows an app follows by `updatedSince`, read from the lists themselves. A warranty has no `updated_at`: it is made, then voided. */
export function followedTables(files) {
  const tables = new Map([["orderItemWarranties", ["createdAt", "voidedAt"]]]);
  for (const { text } of files) for (const [, table] of text.matchAll(/(?:updatedOrder\(|\bupdated: )(\w+)\.updatedAt\b/g)) if (table !== "table") tables.set(table, ["updatedAt"]);
  return tables;
}

/**
 * A write of a followed row whose time is not the database's. Packages/database/src/settled-writes.ts says from the
 * database which changes are all written; it can say nothing of a time the Worker took before it sent the write.
 */
export function followedTimeViolations(files, tables, allow = FOLLOWED_TIME_ALLOW) {
  const violations = [];
  for (const { name, text } of files) {
    if (Object.hasOwn(allow, name) || !/\.(?:insert|update)\(/.test(text)) continue;
    const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, name.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const objects = new Map();
    const collect = (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) objects.set(node.name.text, [...objects.get(node.name.text) ?? [], node.initializer]);
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left) && ts.isIdentifier(node.left.expression)) {
        const key = `${node.left.expression.text}.${node.left.name.text}`;
        objects.set(key, [...objects.get(key) ?? [], node.right]);
      }
      ts.forEachChild(node, collect);
    };
    collect(source);
    const fromDatabase = (value) => ts.isIdentifier(value) ? objects.has(value.text) && objects.get(value.text).every((each) => !ts.isIdentifier(each) && fromDatabase(each)) : /^sql\b/.test(value.getText(source)) && /unixepoch\(|strftime\('%s'|excluded\./.test(value.getText(source));
    const check = (node, columns, table) => {
      const refuse = (value) => violations.push(`${name}:${source.getLineAndCharacterOfPosition(value.getStart(source)).line + 1}: ${table} gets a time that is not the database's (${value.getText(source).slice(0, 60)}); write sql\`unixepoch()\``);
      const values = (inner) => {
        if (ts.isPropertyAssignment(inner) && columns.includes(inner.name.getText(source).replace(/["']/g, ""))) {
          if (!fromDatabase(inner.initializer)) refuse(inner);
          return;
        }
        if (ts.isShorthandPropertyAssignment(inner) && columns.includes(inner.name.text)) refuse(inner);
        ts.forEachChild(inner, values);
      };
      values(node);
      if (!ts.isIdentifier(node)) return;
      for (const object of objects.get(node.text) ?? []) values(object);
      for (const column of columns) for (const value of objects.get(`${node.text}.${column}`) ?? []) if (!fromDatabase(value)) refuse(value);
    };
    const visit = (node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ["insert", "update"].includes(node.expression.name.text) && node.arguments.length === 1) {
        const table = node.arguments[0].getText(source).split(".").at(-1);
        const columns = tables.get(table);
        // The chain that hangs on it: .set(...), .values(...), .onConflictDoUpdate(...).
        for (let call = node; columns && ts.isPropertyAccessExpression(call.parent) && ts.isCallExpression(call.parent.parent); call = call.parent.parent) {
          if (["set", "values", "onConflictDoUpdate"].includes(call.parent.name.text)) for (const argument of call.parent.parent.arguments) check(argument, columns, table);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return violations;
}

function collectFollowedTimeViolations() {
  const read = (paths) => paths.filter((file) => !/\.(?:test|scenario|fixture)\.|\/testing\/|\/eval\//.test(file)).map((file) => ({ name: relative(root, file), text: readFileSync(file, "utf8") }));
  const tables = followedTables(read(codeFiles("apps/api/src/routes/admin").filter((file) => /\/resources[^/]*\.ts$/.test(file))));
  if (tables.size < 20) throw new Error("The lists an app follows can no longer be read from apps/api/src/routes/admin/resources*.ts.");
  return followedTimeViolations(read(["packages/core/src", "apps/api/src"].flatMap((path) => codeFiles(path))), tables);
}

function collectSignInWriteViolations() {
  const files = SIGN_IN_WRITE_ROOTS.flatMap((path) => codeFiles(path))
    .map((file) => ({ name: relative(root, file), text: readFileSync(file, "utf8") }));
  // The public repository carries no tests: a listed seeder under a stripped folder is absent there, not stale.
  const strippedFromPublic = (name) => /(^|\/)__tests__\//.test(name) && !existsSync(resolve(root, dirname(name)));
  const stale = [...Object.keys(CUSTOMER_UPDATE_ALLOW), ...Object.keys(SIGN_IN_TEST_SEEDERS)]
    .filter((name) => !files.some((file) => file.name === name) && !strippedFromPublic(name))
    .map((name) => `${name}: listed for the sign-in writer check but gone`);
  return [...signInWriteViolations(files), ...stale];
}

/** Violations of one policy for the given file texts ({ name, text }). */
export function policyViolations(policy, files) {
  const violations = [];
  for (const { name, text } of files) {
    for (const pattern of policy.forbid ?? []) if (pattern.test(text)) violations.push(`${name}: matches ${pattern}`);
    for (const pattern of policy.require ?? []) if (!pattern.test(text)) violations.push(`${name}: lacks ${pattern}`);
  }
  return violations;
}

// ---------------------------------------------------------------------------
// Right-to-left readiness: logical direction utilities
// ---------------------------------------------------------------------------

/** Tailwind utilities that name a physical side, and their logical spelling. */
const PHYSICAL_UTILITY = /^-?(?:(?:ml|mr|pl|pr|left|right|scroll-m[lr]|scroll-p[lr])-.+|(?:border|rounded)-(?:[lr]|tl|tr|bl|br)(?:-.+)?|(?:text|float)-(?:left|right))$/;

/**
 * Physical utilities that are meant (file -> utilities): centring with a
 * translate, and positions measured from the left in pixels or percent.
 */
export const PHYSICAL_UTILITY_ALLOW = {
  "apps/admin-v2/src/components/ui/dialog.tsx": ["left-1/2"],
  "apps/admin-v2/src/components/admin/shared/FocusPhoto.tsx": ["left-1/2", "left-(--focus-x)"],
  // The navigation's tooltip and flyouts sit at measured pixels beside it, on its page side in either direction.
  "apps/admin-v2/src/components/admin/layout/NavFlyouts.tsx": ["left-(--tip-x)"],
  "apps/admin-v2/src/components/admin/analytics/SalesTrendChart.tsx": ["left-(--dot-x)", "left-(--tip-edge)", "right-(--tip-edge)"],
  // The preview frame and its outlines sit at measured pixels from the canvas' left edge (the frame never mirrors).
  "apps/admin-v2/src/components/admin/online-store/theme-editor/EditorCanvas.tsx": ["left-(--ox)", "left-0", "left-1/2"],
  "apps/admin-v2/src/components/admin/online-store/theme-editor/CanvasTextEditor.tsx": ["left-(--ox)"],
};

/** A class token's utility: the part after its variants (`md:hover:` ...) and `!`. */
function utilityOf(token) {
  let depth = 0;
  let start = 0;
  for (let index = 0; index < token.length; index += 1) {
    const char = token[index];
    if (char === "[" || char === "(") depth += 1;
    else if (char === "]" || char === ")") depth -= 1;
    else if (char === ":" && depth === 0) start = index + 1;
  }
  return { variants: token.slice(0, start), utility: token.slice(start).replace(/^!/, "") };
}

/**
 * Dashboard and storefront class names use logical sides (`ms-`, `pe-`,
 * `inset-s-`, `border-e`, `rounded-s-`, `text-start`), so a right-to-left
 * page mirrors. An `rtl:`/`ltr:` variant marks a deliberate physical pair.
 */
export function physicalUtilityViolations(files, allow = PHYSICAL_UTILITY_ALLOW) {
  const violations = [];
  for (const { name, text } of files) {
    const allowed = new Set(allow[name] ?? []);
    text.split("\n").forEach((line, index) => {
      const code = line.trim();
      if (code.startsWith("//") || code.startsWith("*") || code.startsWith("/*")) return;
      for (const raw of line.match(/[^\s"'`{}]+/g) ?? []) {
        // Unwrap a token's closing parenthesis or trailing punctuation from code (`cn("ml-2")`).
        let token = raw.replace(/[,;]+$/, "");
        while (token.endsWith(")") && (token.match(/\(/g) ?? []).length < (token.match(/\)/g) ?? []).length) token = token.slice(0, -1);
        const { variants, utility } = utilityOf(token);
        if (!PHYSICAL_UTILITY.test(utility) || /(?:^|:)(?:rtl|ltr):$/.test(variants) || allowed.has(utility)) continue;
        violations.push(`${name}:${index + 1}: ${token}`);
      }
    });
  }
  return violations;
}

function collectPhysicalUtilityViolations() {
  return [storefront, "apps/admin-v2/src"]
    .flatMap((path) => codeFiles(path, new Set([".ts", ".tsx", ".astro"])))
    .flatMap((file) => physicalUtilityViolations([{ name: relative(root, file), text: readFileSync(file, "utf8") }]));
}

// ---------------------------------------------------------------------------
// Buyer words come from the storefront's English and Bangla catalogues
// ---------------------------------------------------------------------------

/** Attributes a buyer reads or a screen reader speaks. */
const BUYER_TEXT_ATTRIBUTES = new Set(["aria-label", "aria-description", "aria-roledescription", "aria-valuetext", "placeholder", "title", "alt", "label"]);
/** Text that reads the same in every language: symbols and digits, one lowercase token (a key cap, a unit), a format mask, a link or an address. */
const LANGUAGE_NEUTRAL_TEXT = /^(?:[^A-Za-z]*|[a-z][a-z0-9_-]*|[0-9X#-]{4,}|https?:\/\/\S+|[\w.+-]+@[\w.-]+)$/;
/** Names no language translates. */
const NEVER_TRANSLATED = new Set(["WhatsApp", "Messenger", "Facebook", "Instagram", "Google", "bKash", "Nagad", "Visa", "Mastercard", "PayPal", "Stripe"]);

/**
 * Storefront files whose words are not the buyer's (file -> reason), or the
 * few English values one file may hold (file -> { reason, text }).
 */
export const BUYER_ENGLISH_ALLOW = {
  "apps/storefront/src/pages/theme-preview/library.astro": "the theme editor's section library frame (staff, never buyers)",
  "apps/storefront/src/components/newsletter/NewsletterForm.astro": { reason: "the bot trap's label: hidden from people and assistive technology", text: ["Company website"] },
};

function isBuyerEnglish(raw) {
  const text = raw.replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
  return /[A-Za-z]{2,}/.test(text) && !LANGUAGE_NEUTRAL_TEXT.test(text) && !NEVER_TRANSLATED.has(text);
}

/**
 * Hard-coded English a buyer would read in a TSX or parsed Astro expression:
 * text between tags, a text attribute's literal, and the literal a child
 * expression or a text attribute can evaluate to (`{open ? "Close" : "Open"}`,
 * `{label ?? "Search"}`, `` {`${count} items`} ``). Calls are not followed:
 * a catalogue lookup is the way out.
 */
function jsxBuyerEnglish(source, node, report) {
  const branches = (expression) => {
    if (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression)) return branches(expression.expression);
    if (ts.isConditionalExpression(expression)) return [expression.whenTrue, expression.whenFalse].forEach(branches);
    if (ts.isBinaryExpression(expression)) {
      const operator = expression.operatorToken.kind;
      if (operator === ts.SyntaxKind.BarBarToken || operator === ts.SyntaxKind.QuestionQuestionToken) branches(expression.left);
      if (operator === ts.SyntaxKind.AmpersandAmpersandToken || operator === ts.SyntaxKind.BarBarToken || operator === ts.SyntaxKind.QuestionQuestionToken) branches(expression.right);
      return;
    }
    if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) {
      if (isBuyerEnglish(expression.text)) report(expression, JSON.stringify(expression.text));
    } else if (ts.isTemplateExpression(expression)) {
      const words = [expression.head.text, ...expression.templateSpans.map((span) => span.literal.text)].join(" ");
      if (/[A-Za-z]{2,}/.test(words)) report(expression, expression.getText(source));
    }
  };
  const visit = (child) => {
    if (ts.isJsxText(child)) {
      if (isBuyerEnglish(child.text)) report(child, child.text);
    } else if (ts.isJsxExpression(child) && child.expression && (ts.isJsxElement(child.parent) || ts.isJsxFragment(child.parent))) {
      branches(child.expression);
    } else if (ts.isJsxAttribute(child) && child.initializer && BUYER_TEXT_ATTRIBUTES.has(child.name.getText(source))) {
      if (ts.isStringLiteral(child.initializer)) {
        if (isBuyerEnglish(child.initializer.text)) report(child, `${child.name.getText(source)}=${JSON.stringify(child.initializer.text)}`);
      } else if (ts.isJsxExpression(child.initializer) && child.initializer.expression) {
        branches(child.initializer.expression);
      }
    }
    ts.forEachChild(child, visit);
  };
  if (node.kind !== ts.SyntaxKind.SourceFile) branches(node);
  visit(node);
}

/**
 * The end of the `{ ... }` expression opened at `start`, skipping comments,
 * strings, templates and nested braces (an apostrophe after a letter is a
 * word's, as in JSX text: "store's").
 */
function closingBrace(text, start) {
  let depth = 0;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (char === "/" && text[index + 1] === "/") {
      index = text.indexOf("\n", index);
      if (index === -1) return text.length;
    } else if (char === "/" && text[index + 1] === "*") {
      index = text.indexOf("*/", index + 2) + 1;
      if (index === 0) return text.length;
    } else if (char === "'" && /[\p{L}\p{N}]/u.test(text[index - 1] ?? "")) {
      continue;
    } else if (char === '"' || char === "'" || char === "`") {
      for (index += 1; index < text.length && text[index] !== char; index += 1) if (text[index] === "\\") index += 1;
    } else if (char === "{") depth += 1;
    else if (char === "}" && (depth -= 1) === 0) return index;
  }
  return text.length;
}

/**
 * Hard-coded buyer English in storefront TSX islands and Astro templates
 * (frontmatter, scripts and styles aside). Words come from the en + bn
 * catalogues (lib/*-copy.ts); a Bangla store otherwise shows English.
 */
export function buyerEnglishViolations(files, allow = BUYER_ENGLISH_ALLOW) {
  const violations = [];
  for (const { name, text } of files) {
    const allowed = allow[name];
    if (typeof allowed === "string") continue;
    const allowedText = new Set(allowed?.text ?? []);
    const found = [];
    const lineAt = (offset) => text.slice(0, offset).split("\n").length;
    const record = (offset, value) => {
      const words = value.replace(/\s+/g, " ").trim();
      if (!allowedText.has(words.replace(/^"|"$/g, ""))) found.push(`${name}:${lineAt(offset)}: ${words}`);
    };
    const scan = (code, offset, astroContext) => {
      const kind = name.endsWith(".tsx") || astroContext ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
      const source = ts.createSourceFile(name, astroContext ? `(${code}\n)` : code, ts.ScriptTarget.Latest, true, kind);
      const shift = astroContext ? offset - 1 : 0;
      const report = (node, value) => record(node.getStart(source) + shift, value);
      if (!astroContext) return jsxBuyerEnglish(source, source, report);
      const statement = source.statements[0];
      if (!statement || !ts.isExpressionStatement(statement)) return;
      jsxBuyerEnglish(source, statement.expression.expression, report);
    };
    if (name.endsWith(".tsx")) {
      scan(text, 0);
    } else {
      const frontmatter = /^---\n[\s\S]*?\n---\n/.exec(text);
      let markup = text.slice(0, frontmatter?.[0].length ?? 0).replace(/[^\n]/g, " ") + text.slice(frontmatter?.[0].length ?? 0);
      // A script or style (self-closing too: `<script set:html={json} />`) and a comment carry no buyer words.
      markup = markup.replace(/<(script|style)\b(?:[^<>]*?\/>|[^<>]*?>[\s\S]*?<\/\1>)|<!--[\s\S]*?-->/g, (block) => block.replace(/[^\n]/g, " "));
      let template = "";
      for (let index = 0; index < markup.length; index += 1) {
        if (markup[index] !== "{") {
          template += markup[index];
          continue;
        }
        const end = closingBrace(markup, index);
        const attribute = /([\w:@.-]+)=$/.exec(template.slice(-80))?.[1];
        const inTag = template.lastIndexOf("<") > template.lastIndexOf(">");
        if (!inTag) scan(markup.slice(index + 1, end), index + 1, "child");
        else if (attribute && BUYER_TEXT_ATTRIBUTES.has(attribute)) scan(markup.slice(index + 1, end), index + 1, "text-attribute");
        template += markup.slice(index, end + 1).replace(/[^\n]/g, " ");
        index = end;
      }
      for (const match of template.matchAll(/>([^<>]+)</g)) if (isBuyerEnglish(match[1])) record(match.index + 1, match[1]);
      for (const match of template.matchAll(/\s([\w:-]+)=(["'])(.*?)\2/g)) {
        if (BUYER_TEXT_ATTRIBUTES.has(match[1]) && isBuyerEnglish(match[3])) record(match.index + 1, `${match[1]}=${JSON.stringify(match[3])}`);
      }
    }
    violations.push(...found);
  }
  return violations;
}

function collectBuyerEnglishViolations() {
  // Theme plugins draw buyer pages too; their words go through t(context, { en, bn }).
  const plugins = readdirSync(resolve(root, "plugins")).map((plugin) => `plugins/${plugin}/src`).filter((path) => existsSync(resolve(root, path)));
  return [`${storefront}/components`, `${storefront}/pages`, `${storefront}/layouts`, ...plugins]
    .flatMap((path) => codeFiles(path, new Set([".tsx", ".astro"])))
    .flatMap((file) => buyerEnglishViolations([{ name: relative(root, file), text: readFileSync(file, "utf8") }]));
}

/** The ids of our apps: `scalius.<folder>` for every folder of `plugins/`. */
function ourAppIds() {
  const folder = resolve(root, "plugins");
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => `scalius.${entry.name}`);
}

/**
 * Core, the API, the dashboard and the storefront that treat an app of ours by its id: no other app can get that
 * treatment. There is no list of exceptions: a test store or a gallery reads the id from the app's own manifest.
 */
export function ourAppIdViolations(files, ids) {
  if (ids.length === 0) return [];
  const pattern = new RegExp(`\\b(?:${ids.map(escapeRegExp).join("|")})(?![\\w-])`, "g");
  return files.flatMap(({ name, text }) => {
    const count = [...text.matchAll(pattern)].length;
    return count === 0 ? [] : [`${name}: names an app of ours${count > 1 ? ` ${count} times` : ""}`];
  });
}

function collectOurAppIdViolations() {
  const files = ["packages", "apps"]
    .flatMap((parent) => readdirSync(resolve(root, parent)).map((name) => `${parent}/${name}/src`))
    .filter((path) => existsSync(resolve(root, path)))
    .flatMap((path) => codeFiles(path))
    .filter((file) => !/\.gen\.[a-z]+$/.test(file))
    .map((file) => ({ name: relative(root, file), text: readFileSync(file, "utf8") }));
  return ourAppIdViolations(files, ourAppIds());
}

export function collectSourcePolicyViolations() {
  testSourcesRead = undefined;
  const violations = policies.flatMap((policy) => policyViolations(
    policy,
    policy.paths
      .filter((path) => !policy.optionalPaths || existsSync(resolve(root, path)))
      .flatMap((path) => codeFiles(path, policy.extensions ? new Set(policy.extensions) : undefined)).map((file) => ({
      name: relative(root, file),
      text: readFileSync(file, "utf8"),
    }))
      .filter((file) => !Object.hasOwn(policy.allow ?? {}, file.name)),
  ).map((violation) => `${policy.rule}\n    ${violation}`));
  return [
    ...violations,
    ...collectBuyerEnglishViolations().map((v) => `storefront buyer words come from the en + bn catalogues (apps/storefront/src/lib/*-copy.ts), so a Bangla store never shows English\n    ${v}`),
    ...collectPhysicalUtilityViolations().map((v) => `dashboard and storefront classes use logical sides (ms-, pe-, inset-s-, text-start), so right-to-left pages mirror\n    ${v}`),
    ...collectProcessMemoryViolations().map((v) => `what a process keeps between requests never decides an answer, and says what it is kept under\n    ${v}`),
    ...collectTypedGlobViolations().map((v) => `a glob import is called untyped and cast (import.meta.glob(...) as Record<...>), so Vitest's module cache never keeps a stale file list\n    ${v}`),
    ...collectWallClockBoundViolations().map((v) => `a test bounds counted work (statements, rows, iterations) or its growth (scripts/test-growth.mjs), never milliseconds on the clock\n    ${v}`),
    ...collectWholeModuleMockViolations().map((v) => `a test mock of an internal module spreads the real module (async (importOriginal) => ({ ...(await importOriginal()), ... })) or says why it replaces it (// whole-module mock: <reason>)\n    ${v}`),
    ...collectCoreBoundaryViolations().map((v) => `core domain boundaries (scripts/core-boundaries.mjs)\n    ${v}`),
    ...collectStorefrontClientViolations().map((v) => `a buyer page's scripts never load the storefront Worker's own code; move what both need to its own module (scripts/storefront-client-boundaries.mjs)\n    ${v}`),
    ...collectOurAppIdViolations().map((v) => `no code outside plugins/ names an app of ours: whatever ours can do, any app can do through the manifest and the SDK\n    ${v}`),
    ...collectFollowedTimeViolations().map((v) => `a row an app follows by updatedSince takes its time from the database, or a change is missed (packages/database/src/settled-writes.ts)\n    ${v}`),
    ...collectSignInWriteViolations().map((v) => `how a customer signs in is written only by ${SIGN_IN_WRITER}, which names the version each write read\n    ${v}`),
  ];
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const violations = collectSourcePolicyViolations();
  if (violations.length > 0) {
    console.error("Source policy check failed:");
    for (const violation of violations) console.error(`- ${violation}`);
    process.exitCode = 1;
  } else {
    console.log(`Source policy check: OK (${policies.length + 10} policies)`);
  }
}

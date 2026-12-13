// App access scopes (packages/plugin-sdk/docs/apps.md, "Scopes"; COMMERCE-HOOKS H5):
// the frozen names a manifest asks for (`scopes`), the merchant approves on
// the consent screen, and the platform maps to its RBAC permissions here, in
// this one table. RBAC can be refactored freely; an installed app keeps the
// same scope names.
//
// Part of the versioned plugin API: within `PLUGIN_API_VERSION` names are
// only added, never renamed or removed, and a scope never gains a capability
// its description does not state.
//
// Three tiers:
//   - access scopes (`read_*`, `write_*`) confer RBAC permissions (`rbac`);
//   - protected customer data scopes (`protects`) confer none: each reveals
//     one category of buyer contact data (names, emails, phones, street
//     addresses) wherever the app's access scopes already reach. Without it,
//     those fields read null in operation responses and provider inputs leave
//     them out (./protected-data.ts);
//   - capability scopes (`sensitive`, no `rbac`) confer none either: each
//     widens one host capability the bridge checks by the scope's name
//     (`send_messages_any`: `ctx.messaging` to any address).
// An access scope may also be `sensitive` (stored value, data egress): it
// confers its RBAC and the consent screen marks it Sensitive.
//
// Rules of the table:
//   - `write_*` includes its `read_*` (an app that edits can read what it edits);
//   - no access scope reveals protected customer data by itself;
//   - every RBAC permission is plugin-grantable: no team, agent access or
//     app management (packages/core/src/modules/plugins/grants.ts, checked by
//     its test). `write_webhooks` reaches only the app's own subscriptions
//     (`dashboard.resources.webhook_subscriptions.*`): the staff webhook
//     operations are internal;
//   - `staff` is the one dashboard permission a staff member needs to use an
//     app admin route the manifest gates with this scope (`routes.admin[].scope`).
//
// What a scope lets a third-party app call is its RBAC ∩ the stable
// operations (`x-scalius-agent.stability`); bundled first-party apps also
// reach `beta` operations.

import type { ProtectedCustomerData } from "./protected-data";

/** One scope: the RBAC permissions it confers and the staff permission behind its admin routes. */
export interface PluginScopeDefinition {
  readonly rbac: readonly string[];
  readonly staff: string;
  /** A protected customer data scope: the category it reveals (it confers no RBAC). */
  readonly protects?: ProtectedCustomerData;
  /**
   * The consent screen marks it Sensitive. With no `rbac` it is a capability
   * scope (it widens one host capability); with `rbac`, a sensitive access scope.
   */
  readonly sensitive?: true;
}

const PRODUCTS_READ = ["products.view", "categories.view", "collections.view", "attributes.view"] as const;
const INVENTORY_READ = ["inventory.view"] as const;
const OBJECTS_READ = ["objects.view"] as const;

/**
 * Every value in the table is a literal or one of the constants above, so an
 * app bundle that never reads the scopes (the SDK's root re-exports them)
 * drops the whole table. Keep it so: no spread or call in it.
 */
export const PLUGIN_SCOPES = {
  /** Products, variants with their stock totals and per-location levels, collections, categories, brands and attributes. */
  read_products: { rbac: PRODUCTS_READ, staff: "products.view" },
  /**
   * Create, edit, trash and restore products, variants, collections,
   * categories, brands and attributes; set product custom fields. Never
   * changes stock (`write_inventory`). Permanently deletes only trashed
   * products, categories, brands and collections the app itself created
   * (`dashboard.resources.app_content.delete`), never the store's own.
   */
  write_products: {
    rbac: [
      // read_products' permissions, written out: a spread may run code, so it would keep the table in apps that never read it.
      "products.view",
      "categories.view",
      "collections.view",
      "attributes.view",
      "products.create", "products.edit", "products.delete", "products.restore",
      "categories.create", "categories.edit", "categories.delete", "categories.restore",
      "collections.create", "collections.edit", "collections.delete", "collections.restore", "collections.toggle_status",
      "attributes.create", "attributes.edit", "attributes.delete",
    ],
    staff: "products.edit",
  },
  /** Stock levels per location, locations, suppliers and transfers; purchase orders also need `read_product_costs`. */
  read_inventory: { rbac: INVENTORY_READ, staff: "inventory.view" },
  /**
   * Adjust and set stock (on hand, per location), including the quantities a
   * product or SKU write sets; manage locations, suppliers and transfers
   * (purchase orders also need `read_product_costs`).
   */
  write_inventory: { rbac: ["inventory.view", "products.adjust_stock", "inventory.manage"], staff: "products.adjust_stock" },
  /** Orders, their lines, payments, shipments, returns and timeline; abandoned checkouts. Contact fields need the protected data scopes. */
  read_orders: { rbac: ["orders.view"], staff: "orders.view" },
  /**
   * Create orders, change their status and details, add timeline notes, set
   * order custom fields; request, approve, receive and cancel item returns
   * (receiving restocks what comes back, through the stock ledger).
   */
  write_orders: { rbac: ["orders.view", "orders.create", "orders.edit", "orders.change_status"], staff: "orders.edit" },
  /**
   * Record money received against an invoice (pay-later) order: a bank
   * transfer, cheque or cash. Sensitive: a recorded payment settles the order
   * with no money passing through the store. Gift cards and downloads on an
   * order an app marked paid wait for staff to release a review hold.
   * Charging a saved card is `write_payment_methods`.
   */
  write_payments: { rbac: ["orders.view", "orders.record_payment"], staff: "orders.record_payment", sensitive: true },
  /**
   * Charge a customer's saved payment method for an order with money due,
   * without the customer (a subscription renewal, through its provider), and
   * capture or void an authorized payment. Only the methods kept for this
   * app's own purchase option: an app never sees or charges a method another
   * app (or staff) kept. Lists and removes those methods (brand, last four
   * digits and expiry; never the provider's reference). Sensitive: it takes
   * a buyer's money while they are away.
   */
  write_payment_methods: {
    rbac: ["orders.view", "orders.charge_saved_methods"],
    staff: "orders.charge_saved_methods",
    sensitive: true,
  },
  /**
   * Give money back on an order (`refunds.create`): through the payments it
   * came from or as store credit, never to a destination the app names, with
   * the order lines it is for. Sensitive: it moves money out of the store.
   */
  write_refunds: { rbac: ["orders.view", "orders.refund"], staff: "orders.refund", sensitive: true },
  /** Hand over order lines, create and void fulfilments and courier shipments. */
  write_fulfillments: { rbac: ["orders.view", "orders.manage_shipments"], staff: "orders.manage_shipments" },
  /**
   * Give a buyer the download or licence keys their paid order line bought
   * (as the store's automatic delivery would), give back access that was
   * taken away, and take it away (`digital_access.grant`, `.revoke`). Taking
   * it away cannot be undone by the buyer: the consent screen marks it
   * destructive. Reading an order's access is `read_orders`.
   */
  write_digital_access: { rbac: ["orders.view", "orders.manage_digital_access"], staff: "orders.manage_digital_access" },
  /**
   * Issue the app's coverage of units of an order line as the store's own
   * warranty records (`warranties.issue`), which buyers see and claim like
   * any warranty, and void units' coverage when they are cancelled,
   * refunded or returned (`warranties.void`). Voiding ends a buyer's cover:
   * the consent screen marks it destructive. Reading an order's warranties
   * is `read_orders`.
   */
  write_warranties: { rbac: ["orders.view", "orders.manage_warranties"], staff: "orders.manage_warranties" },
  /** Customers, their tags, saved segments and marketing consent; email, text or push a customer by id (`ctx.messaging`). Contact fields need the protected data scopes. */
  read_customers: { rbac: ["customers.view"], staff: "customers.view" },
  /** Create and edit customers, their tags and custom fields; save and change customer segments (not one a live discount or price list uses, without that area's write scope). */
  write_customers: { rbac: ["customers.view", "customers.create", "customers.edit"], staff: "customers.edit" },
  /** Send marketing email and SMS to customers who agreed to receive it. The platform resolves the address; the app never sees it. */
  write_marketing: { rbac: ["marketing.send"], staff: "marketing.send" },
  /**
   * Email and text any address from the store's sender (`ctx.messaging` with
   * any `to`). Without it an app reaches customers by id, the store's staff
   * and the addresses in its declared `messaging.recipients` fields only.
   * Sensitive: mail from the store's own domain to anyone. Confers no RBAC.
   */
  send_messages_any: { rbac: [], staff: "marketing.send", sensitive: true },
  /** Buyers' and recipients' names. */
  read_customer_names: { rbac: [], staff: "customers.view", protects: "name" },
  /** Buyers' email addresses. */
  read_customer_emails: { rbac: [], staff: "customers.view", protects: "email" },
  /** Buyers' and recipients' phone numbers. */
  read_customer_phones: { rbac: [], staff: "customers.view", protects: "phone" },
  /** Street addresses: address lines, company and neighbourhood (the region is not protected). */
  read_customer_addresses: { rbac: [], staff: "customers.view", protects: "address" },
  /** Discounts and their rules. */
  read_discounts: { rbac: ["discounts.view"], staff: "discounts.view" },
  /** Create, edit, pause, activate and archive discounts. */
  write_discounts: {
    rbac: ["discounts.view", "discounts.create", "discounts.edit", "discounts.delete", "discounts.toggle_status"],
    staff: "discounts.edit",
  },
  /** Content pages. */
  read_content: { rbac: ["pages.view"], staff: "pages.view" },
  /** Create, edit, publish and trash content pages; set their custom fields. */
  write_content: { rbac: ["pages.view", "pages.create", "pages.edit", "pages.delete", "pages.publish"], staff: "pages.edit" },
  /** The store's object types and records outside the app's own namespace (`custom.*`). */
  read_objects: { rbac: OBJECTS_READ, staff: "objects.view" },
  /** Create, edit and delete records of the store's object types. */
  write_objects: { rbac: ["objects.view", "objects.edit"], staff: "objects.edit" },
  /** Files in the media library. */
  read_files: { rbac: ["media.view"], staff: "media.view" },
  /** Import files from an HTTPS address, rename, move and trash them; permanently delete trashed files the app itself imported. */
  write_files: { rbac: ["media.view", "media.upload", "media.delete", "media.manage_folders"], staff: "media.upload" },
  /** Gift cards: balances, transactions, owners and recipients (the code stays masked; recipient contacts need the protected data scopes). */
  read_gift_cards: { rbac: ["gift_cards.view"], staff: "gift_cards.view" },
  /**
   * Issue gift cards, adjust their balances, disable, enable and change
   * expiry. Sensitive: it creates and moves stored value the store owes, so
   * what one app adds a day stays within the merchant's limit. The app never
   * sees a card's code; the store delivers it to the owning customer only,
   * and an app never moves a card with a balance to another owner.
   */
  write_gift_cards: { rbac: ["gift_cards.view", "gift_cards.manage"], staff: "gift_cards.manage", sensitive: true },
  /**
   * Create, edit and delete the app's own webhook subscriptions: endpoints on
   * its approved hosts, for the event topics and the customer data its grant
   * already covers. Never sees or changes the store's other webhooks.
   * Sensitive: store events leave the store.
   */
  write_webhooks: { rbac: ["webhooks.view", "webhooks.manage"], staff: "webhooks.manage", sensitive: true },
  /**
   * Store settings: business details, web addresses, markets, languages,
   * delivery zones and their rates, tax regions and custom field definitions.
   */
  read_settings: { rbac: ["settings.general.view", "settings.shipping_methods.view", "taxes.view"], staff: "settings.general.view" },
  /**
   * Set up and change how the store taxes: tax regions (where it collects
   * tax, and the tax provider of each country, the app's own included), their
   * rates in basis points, tax classes and which products and SKUs belong to
   * which class, and the store's tax switches (collect tax, tax shipping, the
   * default classes, the label and the store-wide provider). Reads all of it.
   * Sensitive: it changes what buyers pay at once, and deleting a region
   * stops collecting tax there.
   */
  write_taxes: { rbac: ["taxes.view", "taxes.manage"], staff: "taxes.manage", sensitive: true },
  /**
   * Create, edit and delete markets and read them: their countries, status,
   * web presence (a subfolder and its language, which an active market
   * publishes), whether prices include tax, the currency they sell in, the
   * exchange rate and its source, the price adjustment and rounding, and the
   * backup market's price increment. Never the store's default language or
   * any other store setting. Sensitive: it changes what buyers pay and where
   * they are sold to at once.
   */
  write_markets: { rbac: ["settings.markets.edit"], staff: "settings.markets.edit", sensitive: true },
  /**
   * Read the theme and change its shared draft: apply the app's own
   * template (its look and homepage) and set section settings, each under
   * the draft revision it read, with a restore point. Never publishes: what
   * buyers see changes only when staff publish the draft. Sensitive: the
   * draft is the next storefront. Confers `settings.theme.edit` only, never
   * the store's business, country or media settings.
   */
  write_themes: { rbac: ["settings.theme.edit"], staff: "settings.theme.edit", sensitive: true },
  /**
   * Read menus, create them, replace their links (up to three levels) and
   * publish them. Never chooses where a menu shows (header, footer).
   * Sensitive: a published menu placed in the header or footer changes what
   * buyers see at once.
   */
  write_navigation: { rbac: ["settings.header.edit"], staff: "settings.header.edit", sensitive: true },
  /** Add and update delivery places (a place dataset) through the place import; never delete them. */
  write_places: {
    rbac: ["settings.delivery_locations.view", "settings.delivery_locations.import"],
    staff: "settings.delivery_locations.import",
  },
  /**
   * Set up delivery: create, change and delete delivery zones (their
   * countries, regions, places and rates: flat, free over an amount, or a
   * courier's quote with a fallback), local pickup points and shipping
   * profiles with their weight and order-value rates, each under the
   * revision it read, and move products between profiles. Reads zones,
   * profiles and places, never markets or taxes. Sensitive: what buyers pay
   * for delivery changes at once.
   */
  write_shipping: {
    rbac: ["settings.shipping_methods.view", "settings.shipping_methods.edit"],
    staff: "settings.shipping_methods.edit",
    sensitive: true,
  },
  /**
   * What the store pays for stock: purchase-order costs (unit costs,
   * shipping, other charges and tax) and the SKU unit costs a receipt may
   * move. Alone it reaches no stable operation (a bundled first-party app
   * also reads inventory valuation with it): beside `read_inventory` it reads
   * purchase orders, beside `write_inventory` it drafts, orders, receives and
   * cancels them, and an app's webhooks for purchase orders need it.
   * Sensitive: costs and margins are the merchant's trade secrets.
   */
  read_product_costs: { rbac: ["products.view_costs"], staff: "products.view_costs", sensitive: true },
  /**
   * The inbox: threads (order, store and chat-channel threads) with their
   * messages, staff notes included, and `conversation.message_received`.
   * The contact's name and address need `read_customer_names` and
   * `read_customer_phones`. Sensitive: buyers' own words.
   */
  read_conversations: { rbac: ["conversations.view"], staff: "conversations.view", sensitive: true },
  /**
   * Reply in a thread and add staff notes (`conversations.create_message`):
   * a public reply reaches the buyer by the thread's own way (email for
   * storefront threads, the chat channel for channel threads), as a staff
   * reply does, and names the app. Sensitive: it speaks for the store.
   */
  write_conversations: { rbac: ["conversations.view", "conversations.reply"], staff: "conversations.reply", sensitive: true },
  /**
   * Send money to payees (`payouts.create`) through a payout provider the
   * merchant installed, and read the payouts the app sent (never another
   * app's). Sensitive: it moves money out of the store.
   */
  write_payouts: { rbac: ["payouts.manage"], staff: "payouts.manage", sensitive: true },
  /**
   * The staff directory: each staff member's id, name, roles and whether
   * they are active, so an app attributes work (who rang up a sale). Never an
   * email, a phone, sign-in details or what they may do.
   */
  read_staff: { rbac: ["staff.view"], staff: "staff.view" },
  /** Product reviews: ratings, text, photos, replies and moderation state. The reviewer's name needs `read_customer_names`. */
  read_reviews: { rbac: ["reviews.view"], staff: "reviews.view" },
  /** Import reviews (a reviews app, a move from another platform) and publish, reject or hide them. */
  write_reviews: { rbac: ["reviews.view", "reviews.moderate"], staff: "reviews.moderate" },
  /** Sales numbers over a bounded period: orders, revenue, average order value and, where the store records them, sessions. */
  read_analytics: { rbac: ["dashboard.analytics"], staff: "dashboard.analytics" },

  // ── Translations, SEO and customer message wording (a translation, SEO or
  // messaging app needs no core change) ──
  /**
   * Every translatable resource's source text and its translations by
   * language and market: products with their options, option values and
   * SKUs, collections, categories, brands, pages, menus, delivery and
   * payment methods, with each one's status and localized web address. It
   * reads only text a translation needs, never prices, stock or orders.
   */
  read_translations: { rbac: ["translations.view"], staff: "translations.view" },
  /**
   * Translate every translatable resource and its web address in the
   * store's languages, and delete a translation, without editing the
   * resource itself. Sensitive: buyers read a translation at once, the
   * checkout's delivery and payment method names included.
   */
  write_translations: { rbac: ["translations.view", "translations.edit"], staff: "translations.edit", sensitive: true },
  /**
   * The store's SEO settings (homepage title and description, social image,
   * product feed and return policy markup) and its URL redirects: read,
   * change, add (thousands at once in an import), re-point and delete the old
   * store addresses that lead to new ones. Never menus or pages.
   */
  write_seo: { rbac: ["settings.seo.edit"], staff: "settings.seo.edit" },
  /**
   * Change the wording of customer emails and SMS per message and language:
   * order updates, digital delivery, gift card and review request messages.
   * Never the sending setup, its credentials, which messages are sent or who
   * receives staff alerts; reading them needs `read_settings` or this.
   * Sensitive: the store sends this wording to its buyers from its own address.
   */
  write_notification_templates: {
    rbac: ["settings.notification_templates.edit"],
    staff: "settings.notification_templates.edit",
    sensitive: true,
  },
} as const satisfies Record<string, PluginScopeDefinition>;

export type PluginScope = keyof typeof PLUGIN_SCOPES;

/** Every scope name, in the table's order (read before write within an area). */
// Marked pure: an app bundle that never reads the scopes leaves the whole table out.
export const PLUGIN_SCOPE_NAMES = /* @__PURE__ */ Object.keys(PLUGIN_SCOPES) as [PluginScope, ...PluginScope[]];

export function isPluginScope(value: string): value is PluginScope {
  return Object.prototype.hasOwnProperty.call(PLUGIN_SCOPES, value);
}

/** Whether the consent screen marks a scope Sensitive by itself: protected customer data, or a sensitive capability. */
export function isSensitivePluginScope(scope: PluginScope): boolean {
  const definition = PLUGIN_SCOPES[scope] as PluginScopeDefinition;
  return definition.protects !== undefined || definition.sensitive === true;
}

/** Whether a scope widens a host capability instead of conferring RBAC (`send_messages_any`). */
export function isCapabilityScope(scope: PluginScope): boolean {
  const definition = PLUGIN_SCOPES[scope] as PluginScopeDefinition;
  return definition.sensitive === true && definition.rbac.length === 0;
}

/** Whether a scope reveals protected customer data instead of conferring RBAC. */
export function isProtectedDataScope(scope: PluginScope): boolean {
  return (PLUGIN_SCOPES[scope] as PluginScopeDefinition).protects !== undefined;
}

/** The RBAC permissions a set of scopes confers (unknown names confer nothing). */
export function pluginScopePermissions(scopes: Iterable<string>): Set<string> {
  const permissions = new Set<string>();
  for (const scope of scopes) {
    if (!isPluginScope(scope)) continue;
    for (const permission of PLUGIN_SCOPES[scope].rbac) permissions.add(permission);
  }
  return permissions;
}

/**
 * The scope a legacy manifest's RBAC permission becomes (stored manifests and
 * grants written before scopes): the first scope in table order that confers
 * it, or null (dropped: a grant only ever narrows).
 */
export function legacyPermissionScope(permission: string): PluginScope | null {
  return PLUGIN_SCOPE_NAMES.find((scope) => (PLUGIN_SCOPES[scope].rbac as readonly string[]).includes(permission)) ?? null;
}

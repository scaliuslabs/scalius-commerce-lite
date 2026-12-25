// What left the contract. An app that was built while a name existed still
// loads with it and never gets it; the merchant reads it on the app's page
// and in its log; a new build is refused with the sentence below. One line
// per name here is all a removal needs besides the removal itself.
//
// Events, provider operations and dashboard operations, so far. A scope, a port
// or a script an app declares can join as a list of its own; a ui piece is used,
// not declared, and takes only the sentence.

/** Event topics that left, with the one to listen to instead; null when nothing took its place. */
export const GONE_EVENTS = {
  "order.fulfilled": "fulfillment.created",
  "customer.redact_requested": "customer.erased",
  // Never sent.
  "customer.data_requested": null,
} as const satisfies Readonly<Record<string, string | null>>;
export type GoneEvent = keyof typeof GONE_EVENTS;

export function isGoneEvent(name: unknown): name is GoneEvent {
  return typeof name === "string" && Object.hasOwn(GONE_EVENTS, name);
}

/** What whoever writes the name reads: the author at a build, the caller of a write, the app's log. */
export function goneEventSentence(name: GoneEvent): string {
  const instead = GONE_EVENTS[name];
  return instead
    ? `The event \`${name}\` is gone: listen to \`${instead}\` instead.`
    : `The event \`${name}\` is gone and nothing takes its place: leave it out.`;
}

/** The gone events a manifest still lists, its features' included, each once. */
export function goneEventsOf(manifest: { events: readonly string[]; features: ReadonlyArray<{ events: readonly string[] }> }): GoneEvent[] {
  return [...new Set([...manifest.events, ...manifest.features.flatMap((feature) => feature.events)].filter(isGoneEvent))];
}

/**
 * Provider operations that left, by port. The store never called one, so an
 * app that has it loses nothing and its merchant is told nothing: only a new
 * build reads the sentence.
 */
const GONE_PROVIDER_OPERATIONS: Readonly<Record<string, readonly string[]>> = {
  courier: ["quote", "reconcileCod"],
  sms: ["deliveryStatus"],
  email: ["deliveryStatus"],
  messaging: ["deliveryStatus"],
};

export function goneProviderOperations(port: string): readonly string[] {
  return GONE_PROVIDER_OPERATIONS[port] ?? [];
}

export function goneProviderOperationSentence(port: string, operation: string): string {
  return `The ${port} operation \`${operation}\` is gone: the store never called it, so leave it out.`;
}

/**
 * Dashboard operations that left because the app operation does the same (rules/apps/one-operation-per-command.md),
 * with that one. No app could call them: an assistant's saved plan or a script of the command line reads the sentence.
 */
export const GONE_OPERATIONS: Readonly<Record<string, string>> = {
  "dashboard.attributes.create": "dashboard.resources.attributes.create",
  "dashboard.attributes.update": "dashboard.resources.attributes.update",
  "dashboard.attributes.trash": "dashboard.resources.attributes.trash",
  "dashboard.attributes.restore": "dashboard.resources.attributes.restore",
  "dashboard.attributes.list_summaries": "dashboard.resources.attributes.list",
  "dashboard.attribute_groups.create": "dashboard.resources.attribute_groups.create",
  "dashboard.attribute_groups.update": "dashboard.resources.attribute_groups.update",
  "dashboard.attribute_groups.trash": "dashboard.resources.attribute_groups.delete",
  "dashboard.attribute_sets.get": "dashboard.resources.attribute_sets.get",
  "dashboard.attribute_sets.replace": "dashboard.resources.attribute_sets.set",
  "dashboard.attribute_values.create": "dashboard.resources.attribute_values.create",
  "dashboard.attribute_values.create_normalized": "dashboard.resources.attribute_values.create",
  "dashboard.attribute_values.list_normalized": "dashboard.resources.attribute_values.list",
  "dashboard.attribute_values.update_by_id": "dashboard.resources.attribute_values.update",
  "dashboard.attribute_values.delete_by_id": "dashboard.resources.attribute_values.delete",
  "dashboard.attribute_values.reorder": "dashboard.resources.attributes.update",
  "dashboard.inventory_suppliers.get": "dashboard.resources.suppliers.get",
  "dashboard.inventory_suppliers.create": "dashboard.resources.suppliers.create",
  "dashboard.inventory_suppliers.update": "dashboard.resources.suppliers.update",
  "dashboard.inventory_transfers.get": "dashboard.resources.inventory_transfers.get",
  "dashboard.inventory_transfers.create": "dashboard.resources.inventory_transfers.create",
  "dashboard.inventory_transfers.update": "dashboard.resources.inventory_transfers.update",
  "dashboard.inventory_transfers.ship": "dashboard.resources.inventory_transfers.ship",
  "dashboard.inventory_transfers.receive": "dashboard.resources.inventory_transfers.receive",
  "dashboard.inventory_transfers.cancel": "dashboard.resources.inventory_transfers.cancel",
  "dashboard.purchase_orders.get": "dashboard.resources.purchase_orders.get",
  "dashboard.purchase_orders.create": "dashboard.resources.purchase_orders.create",
  "dashboard.purchase_orders.update": "dashboard.resources.purchase_orders.update",
  "dashboard.purchase_orders.mark_ordered": "dashboard.resources.purchase_orders.mark_ordered",
  "dashboard.purchase_orders.receive": "dashboard.resources.purchase_orders.receive",
  "dashboard.purchase_orders.cancel": "dashboard.resources.purchase_orders.cancel",
  "dashboard.shipping_profiles.list": "dashboard.resources.shipping_profiles.list",
  "dashboard.shipping_profiles.create": "dashboard.resources.shipping_profiles.create",
  "dashboard.shipping_profiles.update": "dashboard.resources.shipping_profiles.update",
  "dashboard.shipping_profiles.delete": "dashboard.resources.shipping_profiles.delete",
  "dashboard.shipping_zones.create": "dashboard.resources.shipping_zones.create",
  "dashboard.shipping_zones.update": "dashboard.resources.shipping_zones.update",
  "dashboard.shipping_zones.delete": "dashboard.resources.shipping_zones.delete",
  "dashboard.shipping_zones.pickup_update": "dashboard.resources.shipping_zones.update",
  "dashboard.taxes.classes_list": "dashboard.resources.tax_classes.list",
  "dashboard.taxes.classes_create": "dashboard.resources.tax_classes.create",
  "dashboard.taxes.classes_update": "dashboard.resources.tax_classes.update",
  "dashboard.taxes.classes_delete": "dashboard.resources.tax_classes.delete",
  "dashboard.taxes.rates_list": "dashboard.resources.tax_regions.list",
  "dashboard.taxes.rates_create": "dashboard.resources.tax_rates.create",
  "dashboard.taxes.rates_update": "dashboard.resources.tax_rates.update",
  "dashboard.taxes.rates_delete": "dashboard.resources.tax_rates.delete",
  "dashboard.taxes.regions_list": "dashboard.resources.tax_regions.list",
  "dashboard.taxes.regions_get": "dashboard.resources.tax_regions.get",
  "dashboard.taxes.regions_create": "dashboard.resources.tax_regions.create",
  "dashboard.taxes.regions_update": "dashboard.resources.tax_regions.update",
  "dashboard.taxes.regions_delete": "dashboard.resources.tax_regions.delete",
  "dashboard.taxes.settings_get": "dashboard.resources.tax_settings.get",
  "dashboard.taxes.settings_update": "dashboard.resources.tax_settings.update",
  "dashboard.taxes.classifications_list": "dashboard.resources.tax_classifications.list",
  "dashboard.taxes.classifications_update": "dashboard.resources.tax_classifications.set",
  "dashboard.taxes.jurisdictions_list": "dashboard.delivery_locations.list",
};

export function goneOperationSentence(operationId: string): string | null {
  const instead = Object.hasOwn(GONE_OPERATIONS, operationId) ? GONE_OPERATIONS[operationId] : undefined;
  return instead ? `The operation \`${operationId}\` is gone: use \`${instead}\` instead.` : null;
}

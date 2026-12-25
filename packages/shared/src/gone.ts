// What left the contract. An app that was built while a name existed still
// loads with it and never gets it; the merchant reads it on the app's page
// and in its log; a new build is refused with the sentence below. One line
// per name here is all a removal needs besides the removal itself.
//
// Events and provider operations, so far. A scope, a port or a script an app
// declares can join as a list of its own; an operation of the app API or a ui
// piece is used, not declared, and takes only the sentence.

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

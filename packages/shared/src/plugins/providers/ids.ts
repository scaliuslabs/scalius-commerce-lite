// An app provider's id, in a file that imports nothing: every dashboard page
// (the order list's filters are in its shell) and the buyers' checkout test one,
// and `./kinds` brings the words of an app with their amounts and currencies.

/**
 * An app provider's id as merchants select it and as orders, shipments and
 * settings store it: `<plugin id>:<provider id>` (`acme.wallet:pay`).
 * Built-in ids (`stripe`, `pathao`, `cod`) never contain a colon, so the two
 * can never collide, and a persisted id keeps its meaning after the app is
 * removed. A colon is a valid URL path character, so the id is one path
 * segment in callback and webhook URLs.
 */
export function qualifiedProviderId(pluginId: string, providerId: string): string {
  return `${pluginId}:${providerId}`;
}

const PLUGIN_ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/;
const PROVIDER_ID = /^[a-z][a-z0-9_-]{0,47}$/;

/** The plugin and provider of an app provider id; null for a built-in id or anything malformed. */
export function parseQualifiedProviderId(id: unknown): { pluginId: string; providerId: string } | null {
  if (typeof id !== "string") return null;
  const colon = id.indexOf(":");
  if (colon === -1) return null;
  const pluginId = id.slice(0, colon);
  const providerId = id.slice(colon + 1);
  return PLUGIN_ID.test(pluginId) && PROVIDER_ID.test(providerId) ? { pluginId, providerId } : null;
}

export function isQualifiedProviderId(id: unknown): id is string {
  return parseQualifiedProviderId(id) !== null;
}

// What an app's release takes away from stores on the one before: a section,
// a component, a skin or one of their settings it no longer has. A theme
// keeps the merchant's values for them (storefront-theme/app-references.ts),
// but nobody sees them any more, and he did not choose that. `scalius-plugin
// validate --previous` says each one to the author, by name.

interface Setting { key: string; type: string; fields?: readonly Setting[] }
interface Part { settings?: readonly Setting[] }
export interface StorefrontReleaseParts {
  version?: string;
  storefront?: {
    sections?: readonly (Part & { type: string })[];
    components?: readonly (Part & { type: string })[];
    skins?: readonly (Part & { id: string; target: string })[];
  };
}

const UNITS: Record<string, string> = { product_card: "product card", product_main: "product page", listing_main: "listing" };
const unitOf = (target: string) => UNITS[target] ?? target.replace(/^section:/, "");

/** Every part by its name in a sentence, with what buyers see in its place once it is gone. */
function partsOf({ storefront }: StorefrontReleaseParts): Map<string, { settings: readonly Setting[]; without: string }> {
  const entry = (name: string, { settings = [] }: Part, without: string) => [name, { settings, without }] as const;
  return new Map([
    ...(storefront?.sections ?? []).map((part) => entry(`section "${part.type}"`, part, "nothing")),
    ...(storefront?.components ?? []).map((part) => entry(`component "${part.type}"`, part, "nothing")),
    ...(storefront?.skins ?? []).map((part) => entry(`${unitOf(part.target)} skin "${part.id}"`, part, `the store's own ${unitOf(part.target)}`)),
  ]);
}

/** `heading`, `items.photo`: every setting with its place, a list as its fields. */
const settingsOf = (settings: readonly Setting[], at = ""): Array<[path: string, type: string]> =>
  settings.flatMap((setting): Array<[string, string]> => setting.type === "list" ? settingsOf(setting.fields ?? [], `${at}${setting.key}.`) : [[at + setting.key, setting.type]]);

const CHOICES = new Set(["select", "multiselect", "boolean", "number"]);

/** One sentence for each part and setting `previous` had and `next` has not, in the order of `previous`. */
export function storefrontReleasePartNotes(previous: StorefrontReleaseParts, next: StorefrontReleaseParts): string[] {
  const now = partsOf(next);
  const before = previous.version ?? "the previous release";
  return [...partsOf(previous)].flatMap(([name, part]) => {
    const kept = now.get(name);
    if (!kept) return [`The ${name}, which ${before} had, is gone: stores that use it keep what merchants filled in, but buyers see ${part.without} there. Keep it, or say in your release notes what takes its place.`];
    const has = new Set(settingsOf(kept.settings).map(([path]) => path));
    return settingsOf(part.settings).filter(([path]) => !has.has(path)).map(([path, type]) =>
      `The ${name} no longer has "${path}", which ${before} had: ${CHOICES.has(type) ? "what merchants chose there no longer counts" : "what merchants filled in there is not shown any more"}. Keep the setting, or say in your release notes where it went.`);
  });
}

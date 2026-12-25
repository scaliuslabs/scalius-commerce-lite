// What the contract names and this store cannot do yet. The shapes are in the
// manifest and in `ctx` already, so that they are settled before 2.0.0; an app
// that uses one is refused when it is validated, packed or installed
// (manifest-policy.ts), in these words, and never runs with a part missing.
// Whoever builds one deletes it here in the same commit.
import type { PluginManifest } from "./manifest";
import { SCALIUS_PLATFORM_VERSION } from "./api-version";

const notYet = (what: string, instead: string) => `${what} not yet in this version of Scalius (${SCALIUS_PLATFORM_VERSION}). ${instead}`;

/** What `ctx.objects` answers for a query it does not have yet (`object_unindexed_query`). */
export const RANGES_NOT_YET = notYet("Ranges (gte, gt, lte, lt) are", "Match a value, and order by the index's next field with a limit.");
export const TOTALS_NOT_YET = notYet("Totals are", "Leave totals out, and keep a sum in a record of its own, which you write in the same batch.");

type Issue = { path: string; message: string };

/** Every use of something this store cannot do yet, each with what to write instead. */
export function pluginNotYetIssues(manifest: PluginManifest): Issue[] {
  const objects = Object.entries(manifest.objects);
  return [
    ...(manifest.rights ? [{ path: "rights", message: notYet("An app's own rights are", "Leave rights out, and gate a route or screen with its scope.") }] : []),
    ...(manifest.readAppObjects ? [{ path: "readAppObjects", message: notYet("Reading another app's records is", "Leave readAppObjects out: an app reads its own types, and the merchant's with read_objects.") }] : []),
    ...objects.flatMap(([type, { totals }]) => totals ? [{ path: `objects.${type}.totals`, message: TOTALS_NOT_YET }] : []),
    ...objects.flatMap(([type, { fields }]) => fields.flatMap((field, index) => field.type === "money" && Number(field.validations.min ?? 0) < 0
      ? [{ path: `objects.${type}.fields.${index}.validations.min`, message: notYet("Money below zero is", "Keep the amount positive, and which way it went in a field of its own.") }] : [])),
    ...manifest.storefront.components.flatMap(({ targets }, index) => targets.some((target) => target.startsWith("float."))
      ? [{ path: `storefront.components.${index}.targets`, message: notYet("The floating slots are", "Use header.actions, footer.columns or a product slot.") }] : []),
    ...manifest.providers.flatMap((provider) => provider.kind === "courier" && provider.customs
      ? [{ path: `providers.${provider.id}.customs`, message: notYet("Customs facts on a booking are", "Leave customs out: a parcel abroad is booked without them.") }] : []),
  ];
}

/**
 * Which photos a choice shows. On its own, so the gallery's script
 * (scripts/gallery.ts) carries nothing else of the server's helpers.
 */

/** What a choice allows: the photo of each SKU still possible, "" for one without a photo of its own. */
type AllowedPhotos = ReadonlySet<string>;

/**
 * The photos a choice shows, in order: those of the SKUs it allows and those
 * that belong to no SKU, the choice's one photo first. A SKU without a photo of
 * its own is shown by the product's main one (the first).
 */
export function photosForChoice(photos: readonly string[], owned: ReadonlySet<string>, allowed: AllowedPhotos): string[] {
  const shown = photos.filter((id, index) => !owned.has(id) || allowed.has(id) || (index === 0 && allowed.has("")));
  const [own] = allowed.size === 1 ? allowed : [];
  return own && shown.includes(own) ? [own, ...shown.filter((id) => id !== own)] : shown.length > 0 ? shown : [...photos];
}

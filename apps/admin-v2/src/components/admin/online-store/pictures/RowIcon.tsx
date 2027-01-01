import { STOREFRONT_POINT_ICON, storefrontIconOf, type StorefrontIconValue, type StorefrontPlatformSection } from "@scalius/shared/storefront-theme";
import { mediaImageUrl } from "@scalius/shared/media-variants";
import type { MediaPreviews } from "../schema-form/media-previews";
import { LazyIcon } from "./LazyIcon";

/** The icon a point, a card or a column shows in the shop, in its row of the section's list; nothing where it shows none. */
export function RowIcon({ section, item, media }: { section: StorefrontPlatformSection; item: unknown; media: MediaPreviews }) {
  const points = section.type === "usp_strip";
  if (points && section.settings.style === "line") return null;
  const icon = storefrontIconOf((item as { icon?: StorefrontIconValue } | null)?.icon, points ? STOREFRONT_POINT_ICON : undefined);
  if (icon.source === "store") return <LazyIcon name={icon.name} className="size-4 shrink-0" />;
  const picture = icon.source === "image" ? media.previews.get(icon.image) : undefined;
  return picture ? <img src={mediaImageUrl(picture.url, 144)} alt="" className="size-4 shrink-0 object-contain" /> : null;
}

// An icon as an app's component gets it: the store's outline as its lines, the
// merchant's own picture as an image. Where only names are needed, icons.ts.
import type { StorefrontIcon, StorefrontImage } from "../plugins/storefront-protocol";
import { storefrontIconNodes } from "./icon-drawings";
import type { StorefrontIconName, StorefrontIconValue } from "./icons";

export const storefrontNamedIcon = (name: StorefrontIconName): StorefrontIcon => ({
  name, nodes: storefrontIconNodes(name).map(([tag, attributes]) => [tag, { ...attributes }]), image: null,
});

/** The icon ready to draw; null for none, and for a picture that is gone. */
export function storefrontIconView(value: StorefrontIconValue, image: (mediaId: string) => StorefrontImage | null): StorefrontIcon | null {
  if (value.source === "store") return storefrontNamedIcon(value.name);
  const own = value.source === "image" ? image(value.image) : null;
  return own && { name: null, nodes: [], image: own };
}

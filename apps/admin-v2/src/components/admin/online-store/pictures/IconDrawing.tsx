/** One of the store's icons as the shop draws it. The drawings load apart from the forms (`LazyIcon`). */
import { createElement } from "react";
import { storefrontIconNodes } from "@scalius/shared/storefront-theme/icon-drawings";
import { STOREFRONT_ICON_LINES, type StorefrontIconLine, type StorefrontIconName } from "@scalius/shared/storefront-theme";
import { cn } from "@scalius/shared/utils";

export default function IconDrawing({ name, line = "normal", className }: { name: StorefrontIconName; line?: StorefrontIconLine; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={STOREFRONT_ICON_LINES[line]} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cn("size-5", className)}>
      {storefrontIconNodes(name).map(([tag, attributes], at) => createElement(tag, { key: at, ...attributes }))}
    </svg>
  );
}

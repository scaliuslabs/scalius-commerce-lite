/**
 * The modules below a product (ordered, each shown or hidden), as the editor's
 * blocks. They are the theme's `blocks.product.below`, the same on every
 * product page; how the page itself stands is DesignGroups.tsx.
 */
import type { StorefrontProductModule } from "@scalius/shared/storefront-theme";
import { useMessages } from "~/i18n";
import { themeEditorFull } from "~/i18n/theme-editor-panes";
import type { SetTheme, Theme } from "../theme-fields";
import { toggleProductModule } from "../theme-settings";
import { SwitchField } from "./SwitchField";

type Product = Theme["blocks"]["product"];

const setProduct = (setDraft: SetTheme, update: (product: Product) => Product) =>
  setDraft((current) => ({ ...current, blocks: { ...current.blocks, product: update(current.blocks.product) } }));

/** One module below the product: what it shows, and whether product pages show it. */
export function ProductModuleSettings({ theme, module, setDraft }: { theme: Theme; module: StorefrontProductModule; setDraft: SetTheme }) {
  const editor = useMessages(themeEditorFull);
  const shown = theme.blocks.product.below.includes(module);
  return (
    <div className="space-y-4">
      <p className="text-body text-muted-foreground">{editor(`moduleHelp_${module}`)}</p>
      <SwitchField
        id={`theme-product-module-${module}`}
        label={editor("moduleShown")}
        help={editor("moduleShownHelp")}
        checked={shown}
        onCheckedChange={(checked) => setProduct(setDraft, (current) => ({ ...current, below: toggleProductModule(current.below, module, checked) }))}
      />
    </div>
  );
}

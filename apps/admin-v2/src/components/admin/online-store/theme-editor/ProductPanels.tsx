/**
 * The product page as the editor's blocks: the product information area (its
 * layout and what stands in it), the modules below it (ordered, each shown or
 * hidden) and the app blocks. They are the theme's `blocks.product`, the same
 * template every product page renders.
 */
import {
  STOREFRONT_READY_LAYOUTS,
  completeStorefrontLayout,
  storefrontLayoutSketch,
  storefrontProductLayoutStart,
  type StorefrontProductLayoutId,
  type StorefrontProductModule,
} from "@scalius/shared/storefront-theme";
import { cn } from "@scalius/shared/utils";
import { LayoutPicture } from "~/components/admin/layouts/LayoutPicture";
import { useLocale, useMessages } from "~/i18n";
import { onlineStoreMessages } from "~/i18n/online-store";
import { themeEditorFull } from "~/i18n/theme-editor-panes";
import type { SetTheme, Theme } from "../theme-fields";
import { VisualChoice } from "../ThemeChoices";
import { toggleProductModule } from "../theme-settings";
import { SwitchField } from "./ListingPanels";

type Product = Theme["blocks"]["product"];

const setProduct = (setDraft: SetTheme, update: (product: Product) => Product) =>
  setDraft((current) => ({ ...current, blocks: { ...current.blocks, product: update(current.blocks.product) } }));

/**
 * How the product page stands, and the choices that leaves open. Another one
 * brings the choices it starts with. `fixedLayout`: a ready-made layout is
 * being edited, which is one of the five itself ("Stage" never stands as
 * "Facts"): only its choices are here.
 */
export function ProductMainSettings({ theme, setDraft, fixedLayout = false }: { theme: Theme; setDraft: SetTheme; fixedLayout?: boolean }) {
  const t = useMessages(onlineStoreMessages);
  const locale = useLocale();
  const { product } = theme.blocks;
  return (
    <div className="space-y-5">
      {fixedLayout ? null : <VisualChoice
        label={t("productPage")}
        showLabel
        value={product.layout}
        className="grid-cols-2"
        options={STOREFRONT_READY_LAYOUTS.filter(({ kind }) => kind === "product").map((ready) => ({
          value: ready.id,
          label: ready.name[locale],
          sketch: <LayoutPicture sketch={storefrontLayoutSketch(completeStorefrontLayout(theme, ready))} className="w-full" />,
        }))}
        onChange={(layout) => setProduct(setDraft, ({ fewFacts: _fewFacts, ...current }) => {
          const { fewFacts, ...start } = storefrontProductLayoutStart(layout as StorefrontProductLayoutId);
          return { ...current, ...start, ...(fewFacts ? { fewFacts } : {}) };
        })}
      />}
      <div className={cn("space-y-4", !fixedLayout && "border-t border-border pt-4")}>
        {(["quantity", "secondButton", "emi", "whatsapp"] as const).map((key) => (
          <SwitchField
            key={key}
            id={`theme-product-${key}`}
            label={t(`product_${key}`)}
            help={t(`product_${key}Help`)}
            checked={product[key]}
            onCheckedChange={(checked) => setProduct(setDraft, (current) => ({ ...current, [key]: checked }))}
          />
        ))}
      </div>
    </div>
  );
}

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

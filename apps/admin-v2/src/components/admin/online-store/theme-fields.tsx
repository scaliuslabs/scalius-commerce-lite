/**
 * Theme setting controls the Theme page and the theme editor share: the
 * colour scheme and colour fields, fit notes (why a choice shows something
 * else on this store) and a block variant's generated settings.
 */
import type { SettingBindings } from "@scalius/shared/storefront-theme/bindings";
import { SettingBindingScope } from "./schema-form/binding-context";
import { useContext, useEffect, useId, useMemo, useRef, useState, type CSSProperties } from "react";
import * as RadioGroupPrimitive from "@radix-ui/react-radio-group";
import {
  STOREFRONT_COLOR_SCHEMES,
  STOREFRONT_THEME_MIN_CONTRAST,
  STOREFRONT_THEME_PALETTES,
  STOREFRONT_THEME_PALETTE_KEYS,
  isStorefrontThemeHexColor,
  storefrontBlockValue,
  storefrontBrandOf,
  storefrontVariantSpec,
  type StorefrontBlockSlot,
  type StorefrontColorScheme,
  type StorefrontThemeColorSet,
  type StorefrontThemeDocument,
  type StorefrontThemeFallback,
  type StorefrontThemePaletteKey,
} from "@scalius/shared/storefront-theme";
import { cn } from "@scalius/shared/utils";
import { ChevronDown } from "lucide-react";
import { Input } from "~/components/ui/input";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { Switch } from "~/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "~/components/ui/tabs";
import { useFieldProblem } from "~/components/admin/shared/SaveBar";
import { formatNumber, useMessages } from "~/i18n";
import { onlineStoreMessages } from "~/i18n/online-store";
import { themeSettingMessages } from "~/i18n/theme-settings";
import { settingErrors } from "./schema-form/errors";
import { blockLabelScope } from "./schema-form/label-keys";
import { blockSettingSpec, hasSettings } from "./schema-form/registry-forms";
import type { MediaPreviews } from "./schema-form/resource-fields";
import { SchemaSettingsForm } from "./schema-form/SchemaSettingsForm";
import {
  COLOR_ROLE_TOKEN,
  colorFieldId,
  sameDarkPages,
  darkColorsEdited,
  regenerateDarkColors,
  themeColorSetProblem,
  setColorScheme,
  setColorSchemeToggle,
  themeColorProblem,
  themeColorSets,
  themeContrastProblems,
  type ColorRole,
  type ContrastProblem,
  type ThemeBlockSlot,
} from "./theme-settings";
import {
  setThemeBrandColor,
  themeHasBrandColor,
  setThemeColor,
  setThemePalette,
  themeColorFix,
  themePalette,
} from "./theme-color-edits";
import { useLogoColor } from "./logo-color";
import { PreviewColorSetContext, useThemeReveal } from "./theme-reveal";
import { ChoiceField, Field } from "~/components/ui/field";
import { Button } from "~/components/ui/button";
import { ConfirmDialog } from "~/components/admin/shared/ConfirmDialog";

export { useFitReason } from "./use-fit-reason";

export type Theme = StorefrontThemeDocument;
export type SetTheme = (next: Theme | ((theme: Theme) => Theme)) => void;
type MessageKey = keyof (typeof onlineStoreMessages)["en"];

/** What a block variant renders today, for its picker sketch. */
export function variantRenders<Render>(slot: ThemeBlockSlot, variant: string): Render {
  const spec = storefrontVariantSpec(slot, variant);
  return (spec.renders as (settings: unknown) => Render)(spec.defaults);
}

/** Ratios round down, so "4.4:1" never reads as the 4.5:1 it misses. */
const formatRatio = (ratio: number) =>
  formatNumber(Math.floor(ratio * 10) / 10, { minimumFractionDigits: 1, maximumFractionDigits: 1 });

function ColorField({
  id,
  label,
  name,
  value,
  problems,
  help,
  fix,
  onChange,
}: {
  id: string;
  label: string;
  help?: string;
  /** What one press does about the problem. */
  fix?: { label: string; color: string; apply: () => void } | null;
  /** The field's name where its label is not in view (the dark colours' fields say so). */
  name: string;
  value: string;
  /** Text this colour leaves below AA, in plain words. */
  problems: readonly ContrastProblem[];
  onChange: (value: string) => void;
}) {
  const t = useMessages(onlineStoreMessages);
  // What the merchant types stays here; the document takes only a complete #rrggbb.
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const valid = isStorefrontThemeHexColor(typedColor(text));
  const [left, setLeft] = useState(false);
  // What a merchant left half typed, said aloud once the field shows the kept colour again.
  const [discarded, setDiscarded] = useState<string | null>(null);
  const server = useFieldProblem(id);
  const asked = useThemeReveal() !== null;
  const errors = [
    server.error ?? (!valid && (left || server.revealed || asked) ? t("colorInvalid") : undefined),
    ...problems.map((problem) => t(problem.message, {
      ratio: formatRatio(problem.ratio),
      min: formatRatio(STOREFRONT_THEME_MIN_CONTRAST),
    })),
  ].filter((error): error is string => Boolean(error));
  const change = (next: string) => {
    server.clear();
    setDiscarded(null);
    setText(next);
    // The document stores lowercase #rrggbb, and only a complete one.
    const color = typedColor(next);
    if (isStorefrontThemeHexColor(color)) onChange(color);
  };
  return (
    <Field id={id} label={label} help={help}>
      <div className="flex items-center gap-2">
        <label
          style={{ "--swatch": value } as CSSProperties}
          className="relative size-11 shrink-0 cursor-pointer rounded-lg border bg-(--swatch) sm:pointer-fine:size-9"
        >
          <span className="sr-only">{t("pickColor", { name })}</span>
          <input
            type="color"
            value={value}
            onChange={(event) => change(event.target.value)}
            className="absolute inset-0 size-full cursor-pointer opacity-0"
          />
        </label>
        <Input
          id={id}
          value={text}
          maxLength={7}
          spellCheck={false}
          autoComplete="off"
          aria-invalid={errors.length > 0 ? true : undefined}
          aria-describedby={[errors.length > 0 && `${id}-note`, discarded && `${id}-kept`].filter(Boolean).join(" ") || undefined}
          onBlur={() => {
            setLeft(true);
            // Leaving a half-typed colour shows the colour the draft keeps, and says so:
            // the field never disagrees with the draft, and never silently.
            if (!valid) {
              setDiscarded(text.trim() || null);
              setText(value);
            }
          }}
          onChange={(event) => change(event.target.value)}
        />
      </div>
      {errors.length > 0 ? (
        <div id={`${id}-note`} role="alert" className="space-y-1">
          {errors.map((error) => <p key={error} className="text-body text-destructive">{error}</p>)}
        </div>
      ) : null}
      {fix ? (
        <Button type="button" variant="outline" size="sm" onClick={fix.apply} className="h-auto min-h-9 whitespace-normal text-start">
          <span aria-hidden="true" style={{ "--swatch": fix.color } as CSSProperties} className="size-4 shrink-0 rounded-sm border bg-(--swatch)" />
          {fix.label}
        </Button>
      ) : null}
      {/* Always in the page, so a screen reader hears the note when it appears; it names its field, as focus has moved on. */}
      <p id={`${id}-kept`} role="status" className={discarded ? "text-body text-muted-foreground" : "sr-only"}>
        {discarded ? t("colorKept", { name, typed: discarded, kept: value }) : null}
      </p>
    </Field>
  );
}

/** The colour a merchant typed or pasted, as the document stores it: design tools copy "FBF6F0" without its #. */
function typedColor(text: string): string {
  const color = text.trim().toLowerCase();
  return /^[0-9a-f]{6}$/.test(color) ? `#${color}` : color;
}

const COLOR_FIELDS: ReadonlyArray<{ role: ColorRole; label: MessageKey }> = [
  { role: "background", label: "colorBackground" },
  { role: "text", label: "colorText" },
  { role: "buttons", label: "colorButtons" },
  { role: "buttonText", label: "colorButtonText" },
  { role: "highlight", label: "colorHighlight" },
  { role: "highlightText", label: "colorHighlightText" },
];

/** The six colours of one set, each with the readable-text problems it causes. */
function ColorSetFields({ theme, set, setDraft }: { theme: Theme; set: StorefrontThemeColorSet; setDraft: SetTheme }) {
  const t = useMessages(onlineStoreMessages);
  const colors = theme.tokens[set];
  if (!colors) return null;
  const problems = themeContrastProblems(theme, set);
  const fixFor = (role: ColorRole) => {
    const fix = problems.some((problem) => problem.role === role) ? themeColorFix(theme, role, set) : null;
    return fix && {
      color: fix.color,
      label: t(fix.kind === "highlight" ? "colorFixHighlight" : "colorFixShade"),
      apply: () => setDraft((current) => themeColorFix(current, role, set)?.theme ?? current),
    };
  };
  return (
    <div className="grid gap-4 @lg:grid-cols-2">
      {COLOR_FIELDS.map(({ role, label }) => (
        <ColorField
          key={role}
          id={colorFieldId(role, set)}
          label={t(label)}
          name={set === "darkColors" ? t("darkColorName", { name: t(label) }) : t(label)}
          value={colors[COLOR_ROLE_TOKEN[role]]}
          problems={problems.filter((problem) => problem.role === role)}
          fix={fixFor(role)}
          onChange={(value) => setDraft((current) => setThemeColor(current, role, value, set))}
        />
      ))}
    </div>
  );
}

/** Ready-made colour sets, each readable everywhere; the swatches are the page, its panel, the text and the buttons. */
function PaletteChoice({ theme, setDraft }: { theme: Theme; setDraft: SetTheme }) {
  const t = useMessages(onlineStoreMessages);
  const labelId = useId();
  return (
    <div className="space-y-1.5">
      <p id={labelId} className="text-body font-medium">{t("palettes")}</p>
      <RadioGroupPrimitive.Root
        value={themePalette(theme) ?? ""}
        onValueChange={(key) => setDraft((current) => setThemePalette(current, key as StorefrontThemePaletteKey))}
        aria-labelledby={labelId}
        className="grid grid-cols-2 gap-2"
      >
        {STOREFRONT_THEME_PALETTE_KEYS.map((key) => {
          const colors = STOREFRONT_THEME_PALETTES[key];
          return (
            <RadioGroupPrimitive.Item
              key={key}
              value={key}
              className="flex min-h-11 flex-col gap-1.5 rounded-lg border p-2 text-start text-body outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring data-[state=checked]:border-primary data-[state=checked]:bg-muted"
            >
              <span aria-hidden="true" className="flex w-full overflow-hidden rounded-md border">
                {([colors.background, colors.muted, colors.foreground, colors.primary]).map((color, index) => (
                  <span key={index} className="h-6 flex-1 bg-(--swatch)" style={{ "--swatch": color } as CSSProperties} />
                ))}
              </span>
              <span>{t(`palette_${key}`)}</span>
            </RadioGroupPrimitive.Item>
          );
        })}
      </RadioGroupPrimitive.Root>
      <p className="text-body text-muted-foreground">{t("palettesHelp")}</p>
    </div>
  );
}

/** One colour, the logo's, and the whole set is made from it: the shortest way to a store that looks like the brand. */
function BrandColorField({ theme, setDraft, logoUrl }: { theme: Theme; setDraft: SetTheme; logoUrl?: string | null }) {
  const t = useMessages(onlineStoreMessages);
  const { colors } = theme.tokens;
  // What the merchant picked stays in the field while the colours are the ones made from it, even where the buttons take a deeper shade.
  const [picked, setPicked] = useState<string | null>(null);
  // A set the merchant edited, or a ready-made one, has no single brand colour: the field shows its action colour.
  const brand = useMemo(() => (picked && themeHasBrandColor(colors, picked) ? picked : storefrontBrandOf(colors)), [colors, picked]);
  const logo = useLogoColor(logoUrl);
  const pick = (value: string) => {
    setPicked(value);
    setDraft((current) => setThemeBrandColor(current, value));
  };
  return (
    <ColorField
      id="theme-brand-color"
      label={t("brandColor")}
      name={t("brandColor")}
      help={t("brandColorHelp")}
      value={brand ?? colors.primary}
      problems={[]}
      // The logo's colour, one press away while the store has another.
      fix={logo && !themeHasBrandColor(colors, logo) ? { label: t("logoColor"), color: logo, apply: () => pick(logo) } : null}
      onChange={pick}
    />
  );
}

/** "Setting to fix" requests that already opened their tab. */
const SHOWN_REVEALS = new WeakSet<object>();

/**
 * The colour scheme (light, dark or the shopper's device), the shoppers'
 * switch, and the colours: one set, or the colours and the dark colours on
 * two tabs once the store shows dark pages. Turning dark on stores dark
 * colours made from the colours, so a newcomer gets a finished look.
 */
export function ColorFields({ theme, setDraft, logoUrl }: { theme: Theme; setDraft: SetTheme; logoUrl?: string | null }) {
  const t = useMessages(onlineStoreMessages);
  const preview = useContext(PreviewColorSetContext);
  const [ownSet, setOwnSet] = useState<StorefrontThemeColorSet>("colors");
  const sets = themeColorSets(theme);
  const shown = sets.includes(preview?.set ?? ownSet) ? preview?.set ?? ownSet : "colors";
  const show = (set: StorefrontThemeColorSet) => (preview ? preview.setSet(set) : setOwnSet(set));
  // "Setting to fix" opens the tab of the colour set its field is in.
  const reveal = useThemeReveal();
  const showRef = useRef(show);
  showRef.current = show;
  useEffect(() => {
    // Once per request: the group mounting again later keeps the merchant's own tab.
    if (reveal?.group !== "colors" || !reveal.colorSet || SHOWN_REVEALS.has(reveal)) return;
    SHOWN_REVEALS.add(reveal);
    showRef.current(reveal.colorSet);
  }, [reveal]);
  // One brand colour or a ready-made set is enough for most: each colour on its own waits behind a press, or a problem to fix.
  const [opened, setSingle] = useState(false);
  const troubled = themeColorProblem(theme) !== null;
  const single = opened || troubled;
  // It stays open once a problem is fixed: nothing closes under the merchant's hand.
  useEffect(() => {
    if (troubled || reveal?.group === "colors") setSingle(true);
  }, [troubled, reveal]);
  const [confirmRegenerate, setConfirmRegenerate] = useState(false);
  const regenerate = () => {
    setConfirmRegenerate(false);
    setDraft((current) => regenerateDarkColors(current));
  };
  const darkProblem = themeColorSetProblem(theme, "darkColors") !== null;
  const scheme = (value: StorefrontColorScheme) => {
    setDraft((current) => setColorScheme(current, value));
    // The canvas follows the choice: dark shows the dark colours, light the colours.
    if (value !== "system") show(value === "dark" ? "darkColors" : "colors");
  };
  return (
    <div className="space-y-4">
      <BrandColorField theme={theme} setDraft={setDraft} logoUrl={logoUrl} />
      <PaletteChoice theme={theme} setDraft={setDraft} />
      <Field id="theme-color-scheme" label={t("colorScheme")}>
        <SearchableSelect
          id="theme-color-scheme"
          value={theme.tokens.colorScheme}
          options={STOREFRONT_COLOR_SCHEMES.map((value) => ({
            value,
            label: t(`colorScheme_${value}` as MessageKey),
            description: t(`colorScheme_${value}Help` as MessageKey),
          }))}
          onValueChange={(value) => scheme(value as StorefrontColorScheme)}
          triggerClassName="w-full"
        />
      </Field>
      <ChoiceField
        id="theme-color-scheme-toggle"
        label={t("colorSchemeToggle")}
        help={t("colorSchemeToggleHelp")}
        control={(
          <Switch
            id="theme-color-scheme-toggle"
            checked={theme.tokens.colorSchemeToggle}
            aria-describedby="theme-color-scheme-toggle-help"
            onCheckedChange={(checked) => setDraft((current) => setColorSchemeToggle(current, checked))}
          />
        )}
      />
      {sameDarkPages(theme) ? <p className="text-body text-muted-foreground">{t("darkColorsSameAsColors")}</p> : null}
      <button
        type="button"
        aria-expanded={single}
        aria-controls="theme-single-colors"
        onClick={() => setSingle(!single)}
        className="flex h-11 w-full items-center justify-between gap-2 rounded-md text-start text-body font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {t("singleColors")}
        <ChevronDown aria-hidden="true" className={cn("size-4 shrink-0 text-muted-foreground", single && "rotate-180")} />
      </button>
      <div id="theme-single-colors" hidden={!single}>
      {!single ? null : sets.length > 1 ? (
        <Tabs value={shown} onValueChange={(value) => show(value as StorefrontThemeColorSet)}>
          <TabsList aria-label={t("colorSets")}>
            <TabsTrigger value="colors">{t("colorSet_colors")}</TabsTrigger>
            <TabsTrigger value="darkColors">
              {t("colorSet_darkColors")}
              {darkProblem ? (
                <>
                  <span aria-hidden="true" className="size-2 rounded-full bg-destructive" />
                  <span className="sr-only">{t("colorSetNeedsFix")}</span>
                </>
              ) : null}
            </TabsTrigger>
          </TabsList>
          <TabsContent value="colors">
            <ColorSetFields theme={theme} set="colors" setDraft={setDraft} />
          </TabsContent>
          <TabsContent value="darkColors" className="space-y-4">
            <p className="text-body text-muted-foreground">{t("darkColorsHelp")}</p>
            <ColorSetFields theme={theme} set="darkColors" setDraft={setDraft} />
            <div className="space-y-1">
              <Button
                type="button"
                variant="outline"
                disabled={!darkColorsEdited(theme)}
                aria-describedby={darkColorsEdited(theme) ? undefined : "theme-dark-colors-regenerate-help"}
                onClick={() => setConfirmRegenerate(true)}
              >
                {t("darkColorsRegenerate")}
              </Button>
              {/* A disabled button says why (DESIGN C5). */}
              {darkColorsEdited(theme) ? null : (
                <p id="theme-dark-colors-regenerate-help" className="text-body text-muted-foreground">{t("darkColorsFollowing")}</p>
              )}
            </div>
            <ConfirmDialog
              open={confirmRegenerate}
              onOpenChange={setConfirmRegenerate}
              title={t("darkColorsRegenerateTitle")}
              description={t("darkColorsRegenerateDescription")}
              confirmLabel={t("darkColorsRegenerate")}
              onConfirm={regenerate}
            />
          </TabsContent>
        </Tabs>
      ) : (
        <ColorSetFields theme={theme} set="colors" setDraft={setDraft} />
      )}
      </div>
    </div>
  );
}

/** Under a picker: the choice does not fit this store, what shows instead and why. */
export function FitNote({ fallback, name, reason }: {
  fallback: StorefrontThemeFallback | null;
  name: (variant: string) => string;
  reason: (fallback: StorefrontThemeFallback) => string;
}) {
  const t = useMessages(onlineStoreMessages);
  if (!fallback?.resolved) return null;
  return (
    <p role="status" className="text-body text-muted-foreground">
      {t("fitShowsInstead", { name: name(fallback.resolved), reason: reason(fallback) })}
    </p>
  );
}

/** The document with a block's settings replaced, wherever the block sits. */
function withBlockSettings(theme: Theme, slot: StorefrontBlockSlot, settings: Record<string, unknown>, changes?: { bindings?: SettingBindings }): Theme {
  const block = { ...storefrontBlockValue(theme.blocks, slot), settings, ...changes } as never;
  if (slot === "listing") return { ...theme, blocks: { ...theme.blocks, listing: { ...theme.blocks.listing, layout: block } } };
  if (slot === "gallery" || slot === "buyBox") {
    return { ...theme, blocks: { ...theme.blocks, product: { ...theme.blocks.product, [slot]: block } } };
  }
  return { ...theme, blocks: { ...theme.blocks, [slot]: block } };
}

/** The document path of a block's settings, for its field ids. */
const blockPath = (slot: StorefrontBlockSlot) =>
  slot === "listing" ? "blocks.listing.layout.settings" : slot === "gallery" || slot === "buyBox" ? `blocks.product.${slot}.settings` : `blocks.${slot}.settings`;

/** The field id prefix of a block's settings (`theme-blocks-topBar-settings`). */
const blockFieldPrefix = (slot: StorefrontBlockSlot) => `theme-${blockPath(slot).replace(/\./g, "-")}`;

/** The chosen variant's own settings, generated from its registry schema; nothing when it has none. */
export function BlockSettingsFields({ slot, theme, setDraft, media }: {
  slot: StorefrontBlockSlot;
  theme: Theme;
  setDraft: SetTheme;
  media: MediaPreviews;
}) {
  const t = useMessages(themeSettingMessages);
  const block = storefrontBlockValue(theme.blocks, slot);
  const spec = blockSettingSpec(slot, block.variant);
  if (!hasSettings(spec)) return null;
  const errors = new Map([...settingErrors(storefrontVariantSpec(slot, block.variant).settings, block.settings)]
    .map(([path, error]) => [path, t(error.key, error.values)]));
  return (
    <SettingBindingScope bindings={block.bindings} onChange={(bindings) => setDraft((current) => withBlockSettings(current, slot, storefrontBlockValue(current.blocks, slot).settings, { bindings }))}>
    <SchemaSettingsForm
      key={block.variant}
      idPrefix={blockFieldPrefix(slot)}
      scope={blockLabelScope(slot, block.variant)}
      spec={spec}
      value={block.settings}
      errors={errors}
      media={media}
      onChange={(settings) => setDraft((current) =>
        storefrontBlockValue(current.blocks, slot).variant === block.variant ? withBlockSettings(current, slot, settings) : current)}
    />
    </SettingBindingScope>
  );
}

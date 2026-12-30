/**
 * Theme setting controls the Theme page and the theme editor share: the
 * colour scheme and colour fields, fit notes (why a choice shows something
 * else on this store) and a block variant's generated settings.
 */
import type { SettingBindings } from "@scalius/shared/storefront-theme/bindings";
import { SettingBindingScope } from "./schema-form/binding-context";
import { useContext, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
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
import type { ObjectSpec } from "./schema-form/introspect";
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
import { useLogo } from "./logo-color";
import { PreviewColorSetContext, useThemeReveal } from "./theme-reveal";
import { ChoiceField, Field } from "~/components/ui/field";
import { Button } from "~/components/ui/button";
import { ConfirmDialog } from "~/components/admin/shared/ConfirmDialog";

export type Theme = StorefrontThemeDocument;
export type SetTheme = (next: Theme | ((theme: Theme) => Theme)) => void;
type MessageKey = keyof (typeof onlineStoreMessages)["en"];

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
/** One colour, the logo's, and the whole set is made from it: the shortest way to a store that looks like the brand. */
function BrandColorField({ theme, setDraft, logoUrl }: { theme: Theme; setDraft: SetTheme; logoUrl?: string | null }) {
  const t = useMessages(onlineStoreMessages);
  const { colors } = theme.tokens;
  // What the merchant picked stays in the field while the colours are the ones made from it, even where the buttons take a deeper shade.
  const [picked, setPicked] = useState<string | null>(null);
  // A set the merchant edited, or a ready-made one, has no single brand colour: the field shows its action colour.
  const brand = useMemo(() => (picked && themeHasBrandColor(colors, picked) ? picked : storefrontBrandOf(colors)), [colors, picked]);
  const logo = useLogo(logoUrl).color;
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

/** Colours of the shop's own: one brand colour and the set is made from it, or each colour by hand. The ready sets stand in the Design tab. */
export function ColorFields({ theme, setDraft, logoUrl }: { theme: Theme; setDraft: SetTheme; logoUrl?: string | null }) {
  const t = useMessages(onlineStoreMessages);
  return (
    <div className="space-y-6">
      <BrandColorField theme={theme} setDraft={setDraft} logoUrl={logoUrl} />
      <div className="space-y-3 border-t border-border pt-4">
        <h3 className="text-body font-medium">{t("singleColors")}</h3>
        <ColorSetFields theme={theme} set="colors" setDraft={setDraft} />
      </div>
    </div>
  );
}

/**
 * The dark pages: whom they are for (`children`, the choice as pictures), the
 * buyers' own switch, and their colours once a buyer can see them. Turning
 * dark on stores dark colours that go with the shop's, so it looks finished.
 */
export function DarkFields({ theme, setDraft, children }: { theme: Theme; setDraft: SetTheme; children: ReactNode }) {
  const t = useMessages(onlineStoreMessages);
  const [confirmRegenerate, setConfirmRegenerate] = useState(false);
  const edited = darkColorsEdited(theme);
  return (
    <div className="space-y-6">
      {children}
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
      {themeColorSets(theme).includes("darkColors") ? (
        <div className="space-y-3 border-t border-border pt-4">
          <h3 className="text-body font-medium">{t("colorSet_darkColors")}</h3>
          <p className="text-body text-muted-foreground">{t(edited ? "darkColorsHelp" : "darkColorsFollowing")}</p>
          <ColorSetFields theme={theme} set="darkColors" setDraft={setDraft} />
          {edited ? <Button type="button" variant="outline" onClick={() => setConfirmRegenerate(true)}>{t("darkColorsRegenerate")}</Button> : null}
          <ConfirmDialog
            open={confirmRegenerate}
            onOpenChange={setConfirmRegenerate}
            title={t("darkColorsRegenerateTitle")}
            description={t("darkColorsRegenerateDescription")}
            confirmLabel={t("darkColorsRegenerate")}
            onConfirm={() => {
              setConfirmRegenerate(false);
              setDraft((current) => regenerateDarkColors(current));
            }}
          />
        </div>
      ) : null}
    </div>
  );
}

/** The document with a block's settings replaced, wherever the block sits. */
function withBlockSettings(theme: Theme, slot: StorefrontBlockSlot, settings: Record<string, unknown>, changes?: { bindings?: SettingBindings }): Theme {
  const block = { ...storefrontBlockValue(theme.blocks, slot), settings, ...changes } as never;
  if (slot === "listing") return { ...theme, blocks: { ...theme.blocks, listing: { ...theme.blocks.listing, layout: block } } };
  return { ...theme, blocks: { ...theme.blocks, [slot]: block } };
}

/** A form without the settings that stand elsewhere. */
const specWithout = (spec: ObjectSpec, leaveOut: readonly string[] = []): ObjectSpec =>
  leaveOut.length === 0 ? spec : { ...spec, fields: spec.fields.filter((field) => !leaveOut.includes(field.key)) };

/** The document path of a block's settings, for its field ids. */
const blockPath = (slot: StorefrontBlockSlot) =>
  slot === "listing" ? "blocks.listing.layout.settings" : `blocks.${slot}.settings`;

/** The field id prefix of a block's settings (`theme-blocks-topBar-settings`). */
const blockFieldPrefix = (slot: StorefrontBlockSlot) => `theme-${blockPath(slot).replace(/\./g, "-")}`;

/** The chosen variant's own settings, generated from its registry schema; nothing when it has none. */
export function BlockSettingsFields({ slot, theme, setDraft, media, leaveOut }: {
  /** Settings that stand elsewhere as pictures. */
  leaveOut?: readonly string[];
  slot: StorefrontBlockSlot;
  theme: Theme;
  setDraft: SetTheme;
  media: MediaPreviews;
}) {
  const t = useMessages(themeSettingMessages);
  const block = storefrontBlockValue(theme.blocks, slot);
  const spec = specWithout(blockSettingSpec(slot, block.variant), leaveOut);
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

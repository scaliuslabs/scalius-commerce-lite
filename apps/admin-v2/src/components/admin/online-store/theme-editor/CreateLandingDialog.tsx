import { Suspense, useEffect, useState } from "react";
import { STOREFRONT_LANDING_TITLE_MAX, storefrontLandingSlugSchema } from "@scalius/shared/storefront-theme";
import { Button } from "~/components/ui/button";
import { DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Field } from "~/components/ui/field";
import { Badge } from "~/components/ui/badge";
import { RadioGroup, RadioGroupItem } from "~/components/ui/radio-group";
import { useMessages } from "~/i18n";
import { fieldErrorMessages } from "~/i18n/save-bar";
import { themeEditorFull } from "~/i18n/theme-editor-panes";
import type { Theme } from "../theme-fields";
import type { LandingPreset } from "./landing-presets";
import { useAutoHandle } from "~/lib/handle-spelling";
import { lazy } from "~/lib/lazy";

const ProductSelect = lazy(() => import("../schema-form/resource-fields").then((module) => ({ default: module.ProductSelect })));
const BLANK = "blank";

/** Naming a new landing page: its title and the handle in its address. */
export function CreateLandingDialogContent({ open, theme, presets = [], onCreate, onCloseAutoFocus }: {
  open: boolean;
  /** Its frame hears the browser and Escape; this says so to whoever stands in for it (`lib/lazy`). */
  onOpenChange: (open: boolean) => void;
  theme: Theme;
  /** Ready-made pages installed apps offer; the page may start from one. */
  presets?: readonly LandingPreset[];
  onCreate: (slug: string, title: string, start: { preset: LandingPreset; productId: string | null } | null) => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const t = useMessages(themeEditorFull);
  const fieldErrors = useMessages(fieldErrorMessages);
  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [presetKey, setPresetKey] = useState(BLANK);
  const [productId, setProductId] = useState("");
  // Pressing Add says what is missing and goes there; a greyed-out button would keep the reason to itself.
  const [tried, setTried] = useState(false);
  useEffect(() => {
    if (!open) { setTitle(""); setSlug(""); setSlugEdited(false); setPresetKey(BLANK); setProductId(""); setTried(false); }
  }, [open]);
  // Spelled as an ordinary page's: a Bangla title gets its address too.
  const suggested = useAutoHandle(title, "page");
  const handle = slugEdited ? slug : suggested;
  const taken = Boolean(theme.pages.landing[handle]);
  const handleValid = storefrontLandingSlugSchema.safeParse(handle).success && !taken;
  const preset = presets.find((each) => each.key === presetKey) ?? null;
  const slugWrong = !handleValid && (handle !== "" || tried);
  const productMissing = Boolean(preset?.needsProduct) && productId === "";
  const firstProblem = !title.trim() ? "new-landing-title" : !handleValid ? "new-landing-slug" : productMissing ? "new-landing-product" : null;
  return (
      <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>{t("newLanding")}</DialogTitle>
          <DialogDescription>{t("newLandingHelp")}</DialogDescription>
        </DialogHeader>
        <form
          id="new-landing-form"
          method="post"
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (firstProblem) {
              setTried(true);
              document.getElementById(firstProblem)?.focus();
            } else onCreate(handle, title.trim(), preset ? { preset, productId: productId || null } : null);
          }}
        >
          <Field id="new-landing-title" label={t("landingTitle")} error={tried && !title.trim() ? fieldErrors("required") : undefined}>
            <Input id="new-landing-title" value={title} maxLength={STOREFRONT_LANDING_TITLE_MAX} onChange={(event) => setTitle(event.target.value)} autoFocus />
          </Field>
          <Field id="new-landing-slug" label={t("landingSlug")}>
            <Input
              id="new-landing-slug"
              value={handle}
              maxLength={100}
              aria-invalid={slugWrong}
              aria-describedby="landing-slug-help"
              onChange={(event) => { setSlugEdited(true); setSlug(event.target.value); }}
            />
            <p id="landing-slug-help" className={slugWrong ? "text-body text-destructive" : "text-body text-muted-foreground"}>
              {slugWrong ? t(taken ? "landingSlugTaken" : "landingSlugInvalid") : t("landingSlugHelp", { path: `/pages/${handle || "…"}` })}
            </p>
          </Field>
          {presets.length > 0 ? (
            <fieldset className="space-y-2">
              <legend className="text-body font-medium">{t("landingStart")}</legend>
              <RadioGroup value={presetKey} onValueChange={setPresetKey}>
                {[
                  { value: BLANK, label: t("landingBlank"), help: t("landingBlankHelp"), app: null },
                  ...presets.map((each) => ({ value: each.key, label: each.name, help: each.description, app: each.appName })),
                ].map((option) => (
                  <label key={option.value} className="flex min-h-11 items-start gap-3 rounded-md px-2 py-1.5 text-body hover:bg-muted">
                    <span className="flex h-lh items-center"><RadioGroupItem value={option.value} /></span>
                    <span className="min-w-0">
                      <span className="flex flex-wrap items-center gap-2 font-medium">
                        {option.label}
                        {option.app ? <Badge variant="secondary">{t("appBadge")}</Badge> : null}
                      </span>
                      {option.help || option.app ? (
                        <span className="block text-muted-foreground">
                          {[option.help, option.app ? t("appFrom", { app: option.app }) : null].filter(Boolean).join(" ")}
                        </span>
                      ) : null}
                    </span>
                  </label>
                ))}
              </RadioGroup>
            </fieldset>
          ) : null}
          {preset?.needsProduct ? (
            <Field id="new-landing-product" label={t("landingProduct")} error={tried && productMissing ? fieldErrors("required") : undefined}>
              <Suspense fallback={<Input id="new-landing-product" disabled aria-busy="true" />}>
                <ProductSelect id="new-landing-product" value={productId} onChange={setProductId} />
              </Suspense>
              <p className="text-body text-muted-foreground">{t("landingProductHelp")}</p>
            </Field>
          ) : null}
        </form>
        <DialogFooter>
          <Button type="submit" form="new-landing-form">{t("addLanding")}</Button>
        </DialogFooter>
      </DialogContent>
  );
}

/**
 * The style every section takes, last in its settings whoever draws it (the
 * platform, an app's section, an app's design): colors, a picture behind it,
 * width, space above and below, and the screens it shows on. The form is the
 * shared schema (section-style.ts); nothing chosen stores nothing.
 */
import { useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import type { StorefrontSection, StorefrontSectionStyle } from "@scalius/shared/storefront-theme";
import { cn } from "@scalius/shared/utils";
import { useMessages } from "~/i18n";
import { themeSettingMessages } from "~/i18n/theme-settings";
import type { MediaPreviews } from "../schema-form/media-previews";
import { SECTION_STYLE_LABEL_SCOPE, sectionStyleSpec } from "../schema-form/registry-forms";
import { FormSectionContext } from "../pictures/form-context";
import { SchemaSettingsForm } from "../schema-form/SchemaSettingsForm";

export function SectionStyleSettings({ section, media, onChange }: {
  section: StorefrontSection;
  media: MediaPreviews;
  onChange: (style: StorefrontSectionStyle) => void;
}) {
  const t = useMessages(themeSettingMessages);
  const id = useId();
  const [open, setOpen] = useState(false);
  return (
    <section className="-mx-4 mt-4 border-y border-border" data-section-style>
      <h3>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={`${id}-body`}
          onClick={() => setOpen((now) => !now)}
          className="flex h-12 w-full items-center justify-between gap-2 px-4 text-start text-heading-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          {t("y.group")}
          <ChevronDown className={cn("size-4 shrink-0 text-muted-foreground", open && "rotate-180")} aria-hidden="true" />
        </button>
      </h3>
      {open ? (
        <div id={`${id}-body`} className="space-y-4 px-4 pb-4">
          {section.type === "banner" && section.settings.layout !== "full" ? <p className="text-body text-muted-foreground">{t("y.bannerRow")}</p> : null}
          <FormSectionContext.Provider value={section}>
          <SchemaSettingsForm
            idPrefix={`theme-section-style-${section.id}`}
            scope={SECTION_STYLE_LABEL_SCOPE}
            spec={sectionStyleSpec()}
            value={section.style ?? {}}
            onChange={(style) => onChange(style as StorefrontSectionStyle)}
            // A phone version is of a picture: it shows once there is one.
            visible={(path) => path !== "phoneImage" || Boolean(section.style?.image)}
            picturePath={(path) => `style.${path}`}
            media={media}
          />
          </FormSectionContext.Provider>
        </div>
      ) : null}
    </section>
  );
}

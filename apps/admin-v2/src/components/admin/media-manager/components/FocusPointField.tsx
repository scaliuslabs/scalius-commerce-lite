import { useState, type CSSProperties } from "react";
import { mediaImageUrl } from "@scalius/shared/media-variants";
import { cn } from "@scalius/shared/utils";
import { FocusPhoto } from "~/components/admin/shared/FocusPhoto";
import { Field, FieldAction } from "~/components/ui/field";
import { useMessages } from "~/i18n";
import { focusPointMessages } from "~/i18n/focus-point";
import { mediaMessages } from "~/i18n/media";
import type { LibraryMediaFile, MediaFilePoint } from "../types";
import { measureStored } from "../utils/render-pending-renditions";

const CUTS = [["focusSquare", "aspect-square"], ["focusTall", "aspect-3/4"], ["focusWide", "aspect-video"]] as const;

/**
 * The point of a photo that stays in view, with the cuts it gives beside it. The dashboard guesses it for every photo;
 * the merchant moves it here, and "Back to automatic" asks for the guess again.
 */
export function FocusPointField({ file, focus, onChange }: {
  file: LibraryMediaFile;
  focus: MediaFilePoint | null;
  /** Left out for staff who may only look. */
  onChange?: (focus: MediaFilePoint | null) => void;
}) {
  const t = useMessages(mediaMessages);
  const f = useMessages(focusPointMessages);
  const [measuring, setMeasuring] = useState(false);
  const { x, y } = focus ?? { x: 50, y: 50 };
  const measure = async () => {
    if (measuring) return;
    setMeasuring(true);
    // Without an answer the point is given back all the same: the next open dashboard measures the photo.
    const measured = await measureStored(file.id, file.variantWidth!).catch(() => null);
    onChange?.(measured && { ...measured.focus, automatic: true });
    setMeasuring(false);
    // The action goes away with its answer; the keyboard stays with the dot.
    document.getElementById("media-focus")?.focus();
  };
  return (
    <Field
      id="media-focus"
      label={f("title")}
      help={onChange && t("focusHelp")}
      labelAction={onChange && focus && !focus.automatic ? <FieldAction onClick={() => void measure()}>{t(measuring ? "focusMeasuring" : "focusAutomatic")}</FieldAction> : undefined}
    >
      <div className="grid grid-cols-[minmax(0,1fr)_4rem] items-start gap-3">
        <div className="flex justify-center rounded-md bg-muted">
          <FocusPhoto
            id="media-focus"
            aria-describedby={onChange && "media-focus-help"}
            url={file.url}
            focus={{ x, y }}
            onChange={onChange && ((point) => onChange({ ...point, automatic: false }))}
            className="max-h-48 rounded-md"
          />
        </div>
        <div className="flex flex-col gap-2">
          {CUTS.map(([name, shape]) => (
            <img
              key={name}
              src={mediaImageUrl(file.url, 160)}
              alt={t(name)}
              style={{ "--focus": `${x}% ${y}%` } as CSSProperties}
              className={cn("w-full rounded-md bg-muted object-cover object-(--focus)", shape)}
            />
          ))}
        </div>
      </div>
    </Field>
  );
}

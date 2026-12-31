import { useId } from "react";
import { ImageIcon } from "lucide-react";
import { mediaImageUrl } from "@scalius/shared/media-variants";
import { cn } from "@scalius/shared/utils";
import { Button } from "~/components/ui/button";
import { MediaManager } from "~/components/admin/media-manager";
import { useMessages } from "~/i18n";
import { onlineStoreMessages } from "~/i18n/online-store";
import type { StorefrontPictureSize } from "@scalius/shared/storefront-theme/record-pictures";
import { PictureSize } from "./pictures/PictureSize";

/** One image chosen from Files: preview, change, remove. */
export function ImageField({
  label,
  src,
  onChange,
  wide = false,
  size,
}: {
  label: string;
  src: string;
  onChange: (image: { src: string; alt: string }) => void;
  wide?: boolean;
  /** The size it is best made in. */
  size?: StorefrontPictureSize;
}) {
  const t = useMessages(onlineStoreMessages);
  const labelId = useId();
  return (
    <div role="group" aria-labelledby={labelId} className="flex items-center gap-3">
      {/* One preview frame for every row, so labels and buttons line up; a
          square image (favicon) sits centred at icon size inside it. */}
      <div className="grid h-16 w-28 shrink-0 place-items-center overflow-clip rounded-lg border bg-muted">
        {src ? (
          <img
            src={mediaImageUrl(src, 320)}
            alt=""
            className={cn("object-contain", wide ? "max-h-full max-w-full" : "size-10")}
          />
        ) : (
          <ImageIcon className="size-5 text-muted-foreground" aria-hidden />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-2"><p id={labelId} className="text-body font-medium">{label}</p>{size ? <PictureSize size={size} /> : null}</div>
        <div className="mt-1 flex flex-wrap gap-2">
          <MediaManager
            capability="image"
            onSelect={(file) => onChange({ src: file.url, alt: file.altText?.trim() || "" })}
            trigger={
              <Button type="button" variant="outline" size="sm" aria-label={t(src ? "changeImageFor" : "selectImageFor", { name: label })}>
                {src ? t("changeImage") : t("selectImage")}
              </Button>
            }
          />
          {src ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={t("removeItem", { name: label })}
              onClick={() => onChange({ src: "", alt: "" })}
            >
              {t("remove")}
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

import type { StorefrontPictureSize } from "@scalius/shared/storefront-theme/record-pictures";
import { useMessages } from "~/i18n";
import { pictureMessages } from "~/i18n/pictures";

/** The size a picture for a place is best made in, beside its label. Digits as every tool for pictures writes them. */
export function PictureSize({ size }: { size: StorefrontPictureSize }) {
  const t = useMessages(pictureMessages);
  return (
    <span className="shrink-0 text-body text-muted-foreground tabular-nums" title={t("bestSize")}>
      <span className="sr-only">{t("bestSize")}: </span><bdi>{size.width} × {size.height}</bdi>
    </span>
  );
}


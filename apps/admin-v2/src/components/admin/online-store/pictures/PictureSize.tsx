import type { StorefrontPictureSize } from "@scalius/shared/storefront-theme/record-pictures";
import { useMessages } from "~/i18n";
import { pictureSizeMessages } from "~/i18n/picture-size";

/** The size a picture for a place is best made in, beside its label. Digits as every tool for pictures writes them. */
export function PictureSize({ size }: { size: StorefrontPictureSize }) {
  const t = useMessages(pictureSizeMessages);
  return (
    <span className="shrink-0 text-body text-muted-foreground tabular-nums" title={t("bestSize")}>
      <span className="sr-only">{t("bestSize")}: </span><bdi>{size.width} × {size.height}</bdi>
    </span>
  );
}

/** Said under a picture less than half as wide as that. */
export function PictureSmall({ size, width }: { size: StorefrontPictureSize | undefined; width: number | null | undefined }) {
  const t = useMessages(pictureSizeMessages);
  return size && width && width < size.width / 2 ? <p role="status" className="text-body text-warning">{t("small")}</p> : null;
}

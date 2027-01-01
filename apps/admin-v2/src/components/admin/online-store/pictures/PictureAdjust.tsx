/** How a picture lies in its place: all of it, or filling the frame with the point that matters kept in view. Loads when a merchant asks for it. */
import type { StorefrontFocalPoint, StorefrontPictureFit } from "@scalius/shared/storefront-theme";
import { FocusPhoto } from "~/components/admin/shared/FocusPhoto";
import { Button } from "~/components/ui/button";
import { Segmented } from "~/components/ui/segmented";
import { useMessages } from "~/i18n";
import { pictureMessages } from "~/i18n/pictures";

export default function PictureAdjust({ name, url, fit, point, moved, onFit, onPoint }: {
  name: string;
  url: string;
  /** Null: this place is always filled. */
  fit: StorefrontPictureFit | null;
  point: StorefrontFocalPoint;
  /** The merchant set the point here. */
  moved: boolean;
  onFit: (fit: StorefrontPictureFit) => void;
  onPoint: (point: StorefrontFocalPoint | undefined) => void;
}) {
  const t = useMessages(pictureMessages);
  return (
    <>
      {fit ? <Segmented aria-label={t("fitFor", { name })} value={fit} onValueChange={onFit} options={[{ value: "fill", label: t("fill") }, { value: "whole", label: t("whole") }]} /> : null}
      {fit === "whole" ? null : (
        <div className="space-y-1.5">
          <p className="text-body text-muted-foreground">{t("pointHelp")}</p>
          <div className="flex justify-center"><FocusPhoto url={url} focus={point} onChange={onPoint} className="max-h-56 rounded-md" /></div>
          {moved ? <Button type="button" variant="link" size="sm" onClick={() => onPoint(undefined)}>{t("pointBack")}</Button> : null}
        </div>
      )}
    </>
  );
}

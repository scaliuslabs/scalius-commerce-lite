/**
 * The one field for a picture a merchant places. Its preview is the frame that
 * place really has in this theme, on a computer and on a phone, so what is cut
 * off is seen before a word about it is read; beside the label stands the size
 * to make a picture in, and a sentence only when something is wrong. "Adjust"
 * opens under the same preview, which stays in sight: fill the frame or show
 * all of the picture, and the point that stays in view.
 *
 * Decision (January 2027). Shopify keeps the focal point in the file's own
 * window, away from where the picture stands; Squarespace and Wix show one
 * frame and no size; Canva names sizes but knows no theme. Here the frame, the
 * size and the choice stand in one place, and the frame is computed from the
 * theme (@scalius/shared/storefront-theme/pictures.ts), which the storefront's
 * check measures against the shop.
 */
import { Suspense, useId, useState, type CSSProperties, type ReactNode } from "react";
import { ImageIcon, Monitor, Smartphone } from "lucide-react";
import { mediaFocusOf, mediaImageUrl } from "@scalius/shared/media-variants";
import {
  STOREFRONT_SCREEN_WINDOWS, storefrontPictureProblem, storefrontPictureWanted,
  type StorefrontFocalPoint, type StorefrontPictureFacts, type StorefrontPictureFit, type StorefrontPicturePlace, type StorefrontPictureSize, type StorefrontScreen,
} from "@scalius/shared/storefront-theme";
import { cn } from "@scalius/shared/utils";
import { Button } from "~/components/ui/button";
import { MediaManager } from "~/components/admin/media-manager";
import { useFieldProblem } from "~/components/admin/shared/SaveBar";
import { useMessages } from "~/i18n";
import { fieldMessages } from "~/i18n/field";
import { onlineStoreMessages } from "~/i18n/online-store";
import { pictureMessages } from "~/i18n/pictures";
import { lazy } from "~/lib/lazy";
import { mediaPreview, type SectionMediaPreview } from "../schema-form/media-previews";
import { PictureSize } from "./PictureSize";
import { pictureFacts } from "./theme-form";

const PictureAdjust = lazy(() => import("./PictureAdjust"));

/** How the merchant laid the picture; a key left out is the place's own way. */
export interface PictureLaid {
  fit?: StorefrontPictureFit | undefined;
  focalPoint?: StorefrontFocalPoint | undefined;
}

const ICONS = { computer: Monitor, phone: Smartphone } as const;

/** The picture as one screen shows it: the frame's real shape, the picture laid in it as the shop lays it. */
function Frame({ picture, facts, size, whole, point, screen, high }: { picture: SectionMediaPreview | undefined; facts: StorefrontPictureFacts | null; size: StorefrontPictureSize; whole: boolean; point: string; screen: StorefrontScreen; high: number }) {
  const t = useMessages(pictureMessages);
  const Sign = ICONS[screen];
  return (
    <figure data-picture-frame={screen} className="flex min-w-0 flex-col gap-1" style={{ "--ratio": size.width / size.height, "--wide": `${Math.round(high * size.width / size.height)}px` } as CSSProperties}>
      <div className="relative grid aspect-(--ratio) w-(--wide) max-w-full place-items-center overflow-clip rounded-md border bg-muted">
        {picture ? (
          <img src={mediaImageUrl(picture.url, 640)} alt="" decoding="async" style={{ "--point": point } as CSSProperties} className={cn("absolute inset-0 size-full", whole ? "object-contain" : "object-cover object-(--point)", facts?.ground === "white" && "mix-blend-darken")} />
        ) : (
          <ImageIcon className="size-5 text-muted-foreground" aria-hidden="true" />
        )}
      </div>
      <figcaption className="flex justify-center text-muted-foreground"><Sign className="size-3.5" aria-hidden="true" /><span className="sr-only">{t(screen)}</span></figcaption>
    </figure>
  );
}

/** Frames beside each other stand at one height, as high as the panel's width lets them. */
const PANEL = 288;
const MOST = 132;
function highOf(frames: readonly StorefrontPictureSize[]): number {
  const wide = frames.reduce((sum, { width, height }) => sum + width / height, 0);
  return Math.round(Math.min(MOST, (PANEL - 12 * (frames.length - 1)) / wide));
}

export function PictureField({ id, label, name = label, help, optional = false, mediaId, previews, place, laid, onLay, onPick, onRemove, onAlone, error, source }: {
  id: string;
  label: string;
  /** What the buttons call it, where the label alone does not tell it from another ("Slide 2, phone picture"). */
  name?: string;
  help?: ReactNode;
  optional?: boolean;
  mediaId: string | null;
  previews: ReadonlyMap<string, SectionMediaPreview>;
  /** Where it stands; null: a picture without a frame of its own. */
  place: StorefrontPicturePlace | null;
  laid?: PictureLaid;
  /** Left out where the place decides alone. */
  onLay?: (laid: PictureLaid) => void;
  onPick: (picture: SectionMediaPreview) => void;
  onRemove?: () => void;
  /** Takes away the words that lie on the picture, where there are any: asked once a picture is chosen that may have its own. */
  onAlone?: () => void;
  error?: string;
  /** What else this picture can come from. */
  source?: ReactNode;
}) {
  const t = useMessages(onlineStoreMessages);
  const p = useMessages(pictureMessages);
  const fields = useMessages(fieldMessages);
  const server = useFieldProblem(id);
  const panel = useId();
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState(false);
  const shown = error ?? server.error;
  const picture = mediaId ? previews.get(mediaId) : undefined;
  const facts = pictureFacts(picture);
  // The file's own point stands until the merchant sets one here.
  const chosen = laid?.focalPoint && (laid.focalPoint.x !== 50 || laid.focalPoint.y !== 50) ? laid.focalPoint : null;
  const point = chosen ?? (picture ? picture.focus ?? mediaFocusOf(picture.url) : null) ?? { x: 50, y: 50 };
  const frames = (place?.screens ?? []).flatMap((screen) => {
    const size = place!.frame(STOREFRONT_SCREEN_WINDOWS[screen]);
    return size ? [{ screen, size, whole: place!.fit(screen) === "whole" }] : [];
  });
  const lead = frames[0];
  const wanted = lead && storefrontPictureWanted(place!.frame(STOREFRONT_SCREEN_WINDOWS[lead.screen], true)!, lead.screen);
  const problem = place && picture ? storefrontPictureProblem(place, facts) : null;
  const high = highOf(frames.map(({ size }) => size));
  const fit = lead?.whole ? "whole" : "fill";
  const canLay = Boolean(onLay && place && picture);
  return (
    <div id={id} role="group" aria-labelledby={`${id}-label`} aria-describedby={shown || problem ? `${id}-note` : undefined} data-picture-field className="min-w-0 space-y-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <p id={`${id}-label`} className="min-w-0 text-body font-medium">{label}{optional ? <span className="font-normal text-muted-foreground"> {fields("optional")}</span> : null}</p>
        {wanted ? <PictureSize size={wanted} /> : null}
      </div>
      {help ? <p className="text-body text-muted-foreground">{help}</p> : null}
      {frames.length > 0 ? (
        <div className="flex items-end gap-3">
          {frames.map((frame) => <Frame key={frame.screen} {...frame} picture={picture} facts={facts} point={`${point.x}% ${point.y}%`} high={high} />)}
        </div>
      ) : (
        // Where nobody says how it is drawn, the picture as it is.
        <div className="grid h-16 w-24 place-items-center overflow-clip rounded-lg border bg-muted">
          {picture ? <img src={mediaImageUrl(picture.url, 320)} alt="" decoding="async" className="max-h-full max-w-full object-contain" /> : <ImageIcon className="size-5 text-muted-foreground" aria-hidden="true" />}
        </div>
      )}
      {shown ? (
        <p id={`${id}-note`} role="alert" className="text-body text-destructive">{shown}</p>
      ) : problem ? (
        <p id={`${id}-note`} role="status" className="text-body text-warning" data-picture-problem={problem}>
          {p(`problem_${problem}`)}
          {onLay && (problem === "sides" || problem === "ends") ? <>{" "}<Button type="button" variant="link" size="sm" onClick={() => onLay({ ...laid, fit: "whole" })}>{p("showAll")}</Button></> : null}
        </p>
      ) : asking && onAlone ? (
        <p role="status" className="text-body text-muted-foreground" data-picture-words>
          {p("ownWords")}{" "}<Button type="button" variant="link" size="sm" onClick={onAlone}>{p("onlyPicture")}</Button>
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <MediaManager
          capability="image"
          onSelect={(file) => {
            server.clear();
            const chosen = mediaPreview(file);
            // One thing on white has no words of its own.
            setAsking(chosen.ground !== "white" && chosen.ground !== "clear");
            onPick(chosen);
          }}
          trigger={
            <Button type="button" variant="outline" size="sm" aria-label={t(mediaId ? "changeImageFor" : "selectImageFor", { name })} aria-invalid={shown ? true : undefined} aria-describedby={shown ? `${id}-note` : undefined}>
              {mediaId ? t("changeImage") : t("selectImage")}
            </Button>
          }
        />
        {canLay ? (
          <Button type="button" variant="outline" size="sm" aria-expanded={open} aria-controls={panel} aria-label={p("adjustFor", { name })} onClick={() => { setOpen(!open); setAsking(false); }}>{p("adjust")}</Button>
        ) : null}
        {mediaId && onRemove ? (
          <Button type="button" variant="ghost" size="sm" aria-label={t("removeItem", { name })} onClick={() => { server.clear(); onRemove(); }}>{t("remove")}</Button>
        ) : null}
        {source}
      </div>
      {canLay && open ? (
        <div id={panel} className="space-y-3 rounded-lg bg-muted p-3">
          <Suspense fallback={<div className="h-40" aria-hidden="true" />}>
            <PictureAdjust name={name} url={picture!.url} fit={place!.only ? null : fit} point={point} moved={chosen !== null} onFit={(next) => onLay!({ ...laid, fit: next })} onPoint={(focalPoint) => onLay!({ ...laid, focalPoint })} />
          </Suspense>
        </div>
      ) : null}
    </div>
  );
}

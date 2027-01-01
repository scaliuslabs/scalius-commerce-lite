/**
 * An icon a merchant chooses: the icon itself is the button. It opens a small
 * window (IconPicker.tsx) with the store's icons, his own picture, or none.
 */
import { Suspense, useState } from "react";
import { Plus, Puzzle } from "lucide-react";
import { mediaImageUrl } from "@scalius/shared/media-variants";
import { storefrontIconOf, type StorefrontIconName, type StorefrontIconValue } from "@scalius/shared/storefront-theme";
import { cn } from "@scalius/shared/utils";
import { MediaManager } from "~/components/admin/media-manager";
import { Button } from "~/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import { useMessages } from "~/i18n";
import { pictureMessages } from "~/i18n/pictures";
import { lazy } from "~/lib/lazy";
import { mediaPreview, type MediaPreviews } from "../schema-form/media-previews";
import { LazyIcon } from "./LazyIcon";

const loadPicker = () => import("./IconPicker");
const IconPicker = lazy(loadPicker);

/** An icon as a theme keeps it: one of the store's, the merchant's picture, none, or (a phone tab) a file of the theme's app. */
export type IconChoice = StorefrontIconValue | { source: "app"; app: string; file: string };

export function IconField({ id, label, hideLabel = false, value, own, hint = "", none = true, pictures = true, media, onChange, error }: {
  id: string;
  label: string;
  /** The label stands under the icon, or is only spoken. */
  hideLabel?: boolean;
  value: IconChoice | undefined;
  /** What the place shows by itself. */
  own: StorefrontIconName | null;
  /** The words beside it: icons that mean the same come first. */
  hint?: string;
  /** Whether it can be left out. */
  none?: boolean;
  /** Whether it can be a picture of the merchant's own. */
  pictures?: boolean;
  media: MediaPreviews;
  onChange: (value: StorefrontIconValue) => void;
  error?: string;
}) {
  const t = useMessages(pictureMessages);
  const [open, setOpen] = useState(false);
  // Files opens beside the icon window, not in it: that one closes as the focus leaves it.
  const [files, setFiles] = useState(false);
  const shown: IconChoice = value?.source === "app" ? value : storefrontIconOf(value, own);
  const picture = shown.source === "image" ? media.previews.get(shown.image) : undefined;
  const said = shown.source === "none" ? t("iconNone") : shown.source === "image" ? t("iconOwn") : shown.source === "app" ? t("iconApp") : null;
  const choose = (next: StorefrontIconValue) => {
    onChange(next);
    setOpen(false);
  };
  return (
    <div className="flex shrink-0 flex-col items-start gap-1.5" data-icon-field={shown.source === "store" ? shown.name : shown.source}>
      <span id={`${id}-label`} className={cn("text-body font-medium", hideLabel && "sr-only")}>{label}</span>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button id={id} type="button" variant="outline" size="icon" aria-labelledby={`${id}-label ${id}-name`} aria-invalid={error ? true : undefined} onPointerEnter={() => void loadPicker()} onFocus={() => void loadPicker()}>
            {shown.source === "store" ? <LazyIcon name={shown.name} />
              : picture ? <img src={mediaImageUrl(picture.url, 144)} alt="" className="size-5 object-contain" />
                : shown.source === "app" ? <Puzzle className="size-5" aria-hidden="true" /> : <Plus className="size-5 text-muted-foreground" aria-hidden="true" />}
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="flex max-h-(--radix-popover-content-available-height) w-72 max-w-[calc(100vw-1.5rem)] flex-col overflow-hidden p-0" aria-label={label}>
          <Suspense fallback={<div className="h-80" aria-hidden="true" />}>
            <IconPicker chosen={shown} hint={hint} none={none} onChoose={choose} onOwn={pictures ? () => { setOpen(false); setFiles(true); } : undefined} />
          </Suspense>
        </PopoverContent>
      </Popover>
      {pictures ? (
        <MediaManager
          capability="image"
          open={files}
          onOpenChange={setFiles}
          onSelect={(file) => {
            const picked = mediaPreview(file);
            media.remember(picked);
            onChange({ source: "image", image: picked.id });
          }}
        />
      ) : null}
      <span id={`${id}-name`} className="sr-only">{said ?? (shown.source === "store" ? shown.name.replaceAll("-", " ") : "")}</span>
      {error ? <p role="alert" className="text-body text-destructive">{error}</p> : null}
    </div>
  );
}

import { Crosshair, RotateCcw } from "lucide-react";
import {
  HERO_SLIDE_DEFAULT_FOCAL_POINT,
  type HeroSlideFocalPoint,
} from "@scalius/shared/hero-slider";
import { Button } from "~/components/ui/button";
import { FocusPhoto } from "~/components/admin/shared/FocusPhoto";
import { useMessages } from "~/i18n";
import { focusPointMessages } from "~/i18n/focus-point";
import { onlineStoreMessages } from "~/i18n/online-store";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/components/ui/popover";

interface HeroFocalPointEditorProps {
  /** The image's URL (any size; a 960px copy is shown). */
  imageUrl: string;
  /** Names the image in the button's accessible name ("Desktop image of slide 1"). */
  label: string;
  focalPoint: HeroSlideFocalPoint;
  onChange: (focalPoint: HeroSlideFocalPoint) => void;
}

export function HeroFocalPointEditor({
  imageUrl,
  label,
  focalPoint,
  onChange,
}: HeroFocalPointEditorProps) {
  const t = useMessages(onlineStoreMessages);
  const f = useMessages(focusPointMessages);

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          aria-label={t("focusFor", { name: label })}
        >
          <Crosshair />
          {t("focus")}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-80 space-y-3" align="start">
        <div className="space-y-1">
          <p className="text-heading-sm">{f("title")}</p>
          <p className="text-body text-muted-foreground">{t("focusHelp")}</p>
        </div>

        <div className="flex justify-center rounded-md bg-muted">
          <FocusPhoto url={imageUrl} focus={focalPoint} onChange={onChange} className="max-h-64 rounded-md" />
        </div>

        <div className="flex justify-end border-t border-border pt-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onChange({ ...HERO_SLIDE_DEFAULT_FOCAL_POINT })}
          >
            <RotateCcw />
            {t("center")}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

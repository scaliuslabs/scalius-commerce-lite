/**
 * The themes page's parts: the theme in use, lying, with one line for each
 * thing there is to say about it; and every theme and ready look as a still
 * picture in one grid. One of them opened is LookWindow.tsx. Nothing here
 * loads a shop (LookPicture.tsx).
 */
import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { Plus, X, type LucideIcon } from "lucide-react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Card } from "~/components/ui/card";
import { cn } from "@scalius/shared/utils";
import { LookPicture, type LookTokens } from "./LookPicture";

export interface LookCard {
  id: string;
  name: string;
  /** One short line: what it is like. */
  line: string;
  /** What such a shop sells. */
  sells: string;
  tokens: LookTokens;
  pictures?: { computer: string; phone: string | null } | null;
  /** The installed app it comes from. */
  app: string | null;
}

export function ThemeInUse({ look, name, badge, status, actions, children }: { look: Pick<LookCard, "id" | "tokens" | "pictures">; name: string; badge: ReactNode; status: ReactNode; actions: ReactNode; children: ReactNode }) {
  return (
    <Card className="overflow-hidden p-0" data-current-theme>
      <div className="flex flex-wrap items-center gap-4 p-4">
        <span className="relative block w-24 shrink-0 pe-2 pb-1 sm:w-60 sm:pe-5 sm:pb-2">
          <LookPicture {...look} name={name} eager className="aspect-[16/10] rounded-lg shadow-card" />
          {look.pictures && !look.pictures.phone ? null : <LookPicture {...look} name={name} device="phone" eager className="absolute end-0 bottom-0 aspect-[39/72] w-1/5 rounded-md shadow-popover" />}
        </span>
        <div className="flex min-w-0 flex-1 basis-40 flex-col gap-1">
          <h2 className="flex flex-wrap items-center gap-2 text-heading-lg">{name}{badge}</h2>
          <p className="text-body text-muted-foreground">{status}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2 max-sm:w-full max-sm:[&>*:not([data-more])]:flex-auto">{actions}</div>
      </div>
      {children}
    </Card>
  );
}

const TONE = { info: "text-info", warning: "text-warning", critical: "text-destructive" } as const;

/** One thing to say about the theme in use, on one line with what to do about it; `onClose` puts it away. */
export function ThemeStrip({ id, icon: Icon, tone = "info", children, actions, onClose, closeLabel }: { id: string; icon: LucideIcon; tone?: keyof typeof TONE; children: ReactNode; actions?: ReactNode; onClose?: () => void; closeLabel?: string }) {
  return (
    <div data-theme-strip={id} className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-border px-4 py-2 sm:min-h-12">
      <span className="flex min-w-0 flex-1 basis-64 gap-2 text-body">
        <span className="flex h-lh items-center"><Icon aria-hidden="true" className={cn("size-4", TONE[tone])} /></span>
        <span className="min-w-0 wrap-anywhere">{children}</span>
      </span>
      {actions || onClose ? (
        <span className="flex items-center gap-2 max-sm:w-full max-sm:ps-6">
          {actions}
          {onClose ? <Button type="button" variant="ghost" size="icon-sm" className="max-sm:ms-auto" title={closeLabel} aria-label={closeLabel} onClick={onClose}><X aria-hidden="true" /></Button> : null}
        </span>
      ) : null}
    </div>
  );
}

/** A theme that comes with an app which is off: it leads to the app, where it is turned on. */
export interface ThemeOffer { key: string; appId: string; name: string; line: string | null; note: string; picture: string | null }

/** As high as its row, whatever a name beside it needs: the ring round each is the same. */
const TILE = "group flex size-full flex-col gap-2 rounded-xl text-start outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";
const FRAME = "block w-full overflow-hidden rounded-xl bg-muted shadow-card group-hover:shadow-popover";
const PICTURE = "aspect-video transition-transform group-hover:scale-[1.02] motion-reduce:transition-none";

/** Every theme beside each other, by name; what each is like stands in its window and is read out here. Then those of apps that are off, and in the last place, built like the rest, the way to more. */
export function LookGrid({ title, help, looks, offers = [], current, live, suggested, labels, onOpen, more }: {
  title: string;
  help: string;
  looks: readonly LookCard[];
  offers?: readonly ThemeOffer[];
  /** The look of the draft, and the one shoppers see. */
  current: string;
  live: string;
  suggested: string | null;
  labels: { inUse: string; draft: string; app: string; suggested: string };
  onOpen: (id: string) => void;
  /** What the last one says: it leads to the apps. */
  more: string;
}) {
  return (
    <section className="flex flex-col gap-3" aria-labelledby="themes">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <h2 id="themes" className="text-heading-md">{title}</h2>
        <p className="text-body text-muted-foreground">{help}</p>
      </div>
      <ul className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
        {looks.map((look) => (
          <li key={look.id}>
            <button type="button" data-look={look.id} aria-describedby={look.line ? `look-${look.id}` : undefined} onClick={() => onOpen(look.id)} className={TILE}>
              <span className={cn(FRAME, look.id === current && "ring-2 ring-ring")}>
                <LookPicture id={look.id} name={look.name} tokens={look.tokens} pictures={look.pictures ?? null} className={PICTURE} />
              </span>
              <span className="flex w-full flex-wrap items-center gap-x-1.5 gap-y-1 px-0.5 text-body font-medium">
                {look.name}
                {look.id === live ? <Badge variant="success">{labels.inUse}</Badge>
                  : look.id === current ? <Badge variant="warning">{labels.draft}</Badge>
                  : look.app ? <Badge variant="secondary">{labels.app}</Badge>
                    : look.id === suggested ? <Badge variant="info">{labels.suggested}</Badge> : null}
              </span>
            </button>
            {look.line ? <p id={`look-${look.id}`} hidden>{look.line}</p> : null}
          </li>
        ))}
        {offers.map(({ key, appId, name, line, note, picture }) => (
          <li key={key}>
            <Link to="/admin/apps/$pluginId" params={{ pluginId: appId }} data-theme-offer={key} title={note} className={TILE}>
              <span className={FRAME}>
                {picture ? <img src={picture} alt="" width={1200} height={900} loading="lazy" decoding="async" className={cn("block w-full object-cover object-top opacity-60", PICTURE)} /> : <span className="block aspect-video" />}
              </span>
              <span className="flex w-full flex-wrap items-center gap-x-1.5 gap-y-1 px-0.5 text-body font-medium">{name}<Badge variant="secondary">{labels.app}</Badge></span>
              <span className="sr-only">{line} {note}</span>
            </Link>
          </li>
        ))}
        <li>
          <Link to="/admin/apps" data-theme-more className={TILE}>
            <span className="grid aspect-video w-full place-items-center rounded-xl border border-dashed border-input group-hover:bg-accent"><Plus aria-hidden="true" className="size-5" /></span>
            <span className="px-0.5 text-body font-medium">{more}</span>
          </Link>
        </li>
      </ul>
    </section>
  );
}

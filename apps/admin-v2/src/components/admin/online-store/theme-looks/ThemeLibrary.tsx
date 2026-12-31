/**
 * The themes page's parts: the look the shop has on, large, as a computer and
 * a phone show it; the themes and the other ready looks as still pictures;
 * and one of them opened. Nothing here loads a shop (LookPicture.tsx).
 */
import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { Badge } from "~/components/ui/badge";
import { Card } from "~/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Segmented } from "~/components/ui/segmented";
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

export function ThemeInUse({ look, name, badge, actions, children }: { look: Pick<LookCard, "id" | "tokens" | "pictures">; name: string; badge: ReactNode; actions: ReactNode; children: ReactNode }) {
  return (
    <Card className="overflow-hidden p-0" data-current-theme>
      <div className="flex items-end justify-center gap-4 bg-muted px-4 pt-6 sm:gap-8 sm:px-10 sm:pt-10">
        <LookPicture {...look} name={name} eager className="aspect-[16/10] max-w-3xl rounded-t-xl shadow-card" />
        <span className="hidden w-1/5 max-w-52 sm:block"><LookPicture {...look} name={name} device="phone" eager className="aspect-[39/72] rounded-t-2xl shadow-card" /></span>
      </div>
      <div className="flex flex-col gap-4 border-t border-border p-4 sm:flex-row sm:items-center">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h2 className="flex flex-wrap items-center gap-2 text-heading-lg">{name}{badge}</h2>
          {children}
        </div>
        <div className="flex flex-wrap gap-2">{actions}</div>
      </div>
    </Card>
  );
}

/** A theme that comes with an app which is off: it leads to the app, where it is turned on. */
export interface ThemeOffer { key: string; appId: string; name: string; line: string | null; note: string; picture: string | null }

/** Looks beside each other: the themes large (three in a row), the other looks four in a row; then the themes of apps that are off, and `after` in a place of its own. */
export function LookGrid({ id, title, help, looks, offers = [], large = false, current, live, suggested, labels, onOpen, after }: {
  id: string;
  title: string;
  help: string;
  looks: readonly LookCard[];
  offers?: readonly ThemeOffer[];
  large?: boolean;
  /** The look of the draft, and the one shoppers see. */
  current: string;
  live: string;
  suggested: string | null;
  labels: { inUse: string; draft: string; app: string; suggested: string };
  onOpen: (id: string) => void;
  after?: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-4" aria-labelledby={id}>
      <div className="flex flex-col gap-1">
        <h2 id={id} className="text-heading-md">{title}</h2>
        <p className="text-body text-muted-foreground">{help}</p>
      </div>
      <ul className={cn("grid grid-cols-2 gap-x-4 gap-y-6", large ? "lg:grid-cols-3" : "lg:grid-cols-4")}>
        {looks.map((look) => (
          <li key={look.id}>
            <button type="button" data-look={look.id} onClick={() => onOpen(look.id)} className="group flex w-full flex-col gap-2 rounded-xl text-start outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background">
              <span className={cn("block w-full overflow-hidden rounded-xl bg-muted shadow-card group-hover:shadow-popover", look.id === current && "ring-2 ring-ring")}>
                <LookPicture id={look.id} name={look.name} tokens={look.tokens} pictures={look.pictures ?? null} className="aspect-[4/3] transition-transform group-hover:scale-[1.02] motion-reduce:transition-none" />
              </span>
              <span className="flex w-full flex-col px-0.5">
                <span className="flex w-full flex-wrap items-center gap-x-1.5 gap-y-1 text-body font-medium">
                  {look.name}
                  {look.id === live ? <Badge variant="success">{labels.inUse}</Badge>
                    : look.id === current ? <Badge variant="warning">{labels.draft}</Badge>
                    : look.app ? <Badge variant="secondary">{labels.app}</Badge>
                      : look.id === suggested ? <Badge variant="info">{labels.suggested}</Badge> : null}
                </span>
                <span className="line-clamp-2 text-body text-muted-foreground">{look.line}</span>
              </span>
            </button>
          </li>
        ))}
        {offers.map(({ key, appId, name, line, note, picture }) => (
          <li key={key}>
            <Link to="/admin/apps/$pluginId" params={{ pluginId: appId }} data-theme-offer={key} className="group flex w-full flex-col gap-2 rounded-xl text-start outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background">
              <span className="block w-full overflow-hidden rounded-xl bg-muted shadow-card group-hover:shadow-popover">
                {picture ? <img src={picture} alt="" width={1200} height={900} loading="lazy" decoding="async" className="block aspect-[4/3] w-full object-cover object-top transition-transform group-hover:scale-[1.02] motion-reduce:transition-none" /> : <span className="block aspect-[4/3]" />}
              </span>
              <span className="flex w-full flex-col px-0.5">
                <span className="flex w-full flex-wrap items-center gap-x-1.5 gap-y-1 text-body font-medium">{name}<Badge variant="secondary">{labels.app}</Badge></span>
                {line ? <span className="line-clamp-2 text-body text-muted-foreground">{line}</span> : null}
                <span className="text-body text-muted-foreground">{note}</span>
              </span>
            </Link>
          </li>
        ))}
        {after ? <li>{after}</li> : null}
      </ul>
    </section>
  );
}

/** A look opened from the page: large, as a computer or a phone shows it, what it is for, and what taking it changes. */
export function LookDialog({ look, open, onOpenChange, labels, device, onDevice, actions, children }: {
  look: LookCard;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  labels: { computer: string; phone: string; shownAs: string };
  device: "computer" | "phone";
  onDevice: (device: "computer" | "phone") => void;
  actions: ReactNode;
  children: ReactNode;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{look.name}</DialogTitle>
          <DialogDescription>{look.line}{look.sells ? <><br />{look.sells}</> : null}</DialogDescription>
        </DialogHeader>
        <Segmented aria-label={labels.shownAs} value={device} onValueChange={onDevice} options={[{ value: "computer", label: labels.computer }, { value: "phone", label: labels.phone }]} />
        {/* Clipped, not hidden: a box of a fixed shape that hides gives its row no height in a window that scrolls, and the words would lie on it. */}
        <div data-look-picture className="flex aspect-[16/10] w-full justify-center overflow-clip rounded-xl bg-muted">
          {device === "computer"
            ? <LookPicture id={look.id} name={look.name} tokens={look.tokens} pictures={look.pictures ?? null} eager className="h-full" />
            : <span className="mt-6 block w-2/5 shrink-0 overflow-hidden rounded-t-2xl shadow-card"><LookPicture id={look.id} name={look.name} tokens={look.tokens} pictures={look.pictures ?? null} device="phone" eager className="aspect-[39/78]" /></span>}
        </div>
        {children}
        <DialogFooter>{actions}</DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The themes page: the look the shop has on, large, as a computer and a
 * phone show it; under it the ready looks as still pictures. Every picture is
 * a file made with the build (scripts/theme-pictures.mjs): nothing on this
 * page draws a shop, so it is there at once.
 */
import type { ReactNode } from "react";
import { Badge } from "~/components/ui/badge";
import { Card } from "~/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Segmented } from "~/components/ui/segmented";
import { cn } from "@scalius/shared/utils";

export interface LookCard {
  id: string;
  name: string;
  /** One short line: what it is like. */
  line: string;
  computer: string;
  phone: string;
  /** Page, ink and button. */
  colours: readonly string[];
  /** It comes from an installed app. */
  app?: boolean;
}

export function ThemeInUse({ look, label, status, actions }: { look: LookCard; label: string; status: ReactNode; actions: ReactNode }) {
  return (
    <Card className="overflow-hidden p-0">
      <div className="flex items-end justify-center gap-4 bg-muted px-4 pt-6 sm:gap-8 sm:px-10 sm:pt-10">
        <img src={look.computer} alt="" width="1200" height="900" className="aspect-[16/10] w-full max-w-3xl rounded-t-xl object-cover object-top shadow-card" />
        <img src={look.phone} alt="" width="390" height="780" className="hidden aspect-[39/72] w-1/5 max-w-52 rounded-t-2xl object-cover object-top shadow-card sm:block" />
      </div>
      <div className="flex flex-col gap-4 border-t p-4 sm:flex-row sm:items-center">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex items-center gap-2">
            <h2 className="text-heading-lg font-semibold">{look.name}</h2>
            <Badge variant="success">{label}</Badge>
          </div>
          <p className="text-body text-muted-foreground">{status}</p>
        </div>
        <div className="flex flex-wrap gap-2">{actions}</div>
      </div>
    </Card>
  );
}

/** Looks beside each other: the themes large (three in a row), the other looks four in a row. `after` stands in the last place. */
export function LookGrid({ id, title, help, looks, large = false, current, labels, onOpen, after }: {
  id: string; title: string; help: string; looks: readonly LookCard[]; large?: boolean; current: string; labels: { inUse: string; app: string }; onOpen: (id: string) => void; after?: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-4" aria-labelledby={id}>
      <div className="flex flex-col gap-1">
        <h2 id={id} className="text-heading-md font-semibold">{title}</h2>
        <p className="text-body text-muted-foreground">{help}</p>
      </div>
      <ul className={cn("grid grid-cols-2 gap-x-4 gap-y-6", large ? "lg:grid-cols-3" : "lg:grid-cols-4")}>
        {looks.map((look) => (
          <li key={look.id}>
            <button type="button" onClick={() => onOpen(look.id)} className="group flex w-full flex-col gap-2 rounded-xl text-start">
              <span className={cn("block w-full overflow-hidden rounded-xl bg-muted shadow-card group-hover:shadow-popover", look.id === current && "ring-2 ring-ring")}>
                <img src={look.computer} alt="" width="1200" height="900" loading="lazy" className="aspect-[4/3] w-full object-cover object-top transition-transform group-hover:scale-[1.02]" />
              </span>
              <span className="flex w-full flex-col px-0.5">
                <span className="flex w-full items-center gap-1.5 text-body font-medium">
                  <span className="truncate">{look.name}</span>
                  {look.id === current ? <Badge variant="success">{labels.inUse}</Badge> : look.app && <Badge variant="secondary">{labels.app}</Badge>}
                  <span className="ms-auto flex items-center ps-1" aria-hidden="true">
                    {look.colours.map((colour, at) => <span key={at} className="-ms-1 size-4 rounded-full border border-border" style={{ background: colour }} />)}
                  </span>
                </span>
                <span className="text-body text-muted-foreground">{look.line}</span>
              </span>
            </button>
          </li>
        ))}
        {after && <li>{after}</li>}
      </ul>
    </section>
  );
}

/** A look opened from the page: large, as a computer or a phone shows it, and the two things one can do with it. */
export function LookDialog({ look, open, onOpenChange, labels, device, onDevice, note, actions }: {
  look: LookCard; open: boolean; onOpenChange: (open: boolean) => void; labels: { computer: string; phone: string; shownAs: string }; device: "computer" | "phone"; onDevice: (device: "computer" | "phone") => void; note: string; actions: ReactNode;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{look.name}</DialogTitle>
          <DialogDescription>{look.line}</DialogDescription>
        </DialogHeader>
        <Segmented aria-label={labels.shownAs} value={device} onValueChange={onDevice} options={[{ value: "computer", label: labels.computer }, { value: "phone", label: labels.phone }]} />
        <div className="flex aspect-[4/3] w-full justify-center overflow-hidden rounded-xl bg-muted">
          {device === "computer"
            ? <img src={look.computer} alt="" width="1200" height="900" className="size-full object-cover object-top" />
            : <img src={look.phone} alt="" width="390" height="780" className="mt-6 h-full rounded-t-2xl object-cover object-top shadow-card" />}
        </div>
        <p className="text-body text-muted-foreground">{note}</p>
        <DialogFooter>{actions}</DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

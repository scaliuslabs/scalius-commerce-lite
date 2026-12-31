/**
 * A look opened from the themes page: large, as a computer or a phone shows
 * it, what it is for, and what taking it changes, worked out as the server
 * will do it. Loaded once the page stands, since most of it is that reckoning.
 */
import { useMemo, useState, type ReactNode } from "react";
import { formatList } from "@scalius/shared/locale-words";
import {
  storefrontRestoredTemplatePlan,
  storefrontStartTemplate,
  storefrontThemeTemplateKey,
  switchStorefrontTemplate,
  type StorefrontSection,
  type StorefrontStartId,
  type StorefrontTemplateId,
  type StorefrontTemplateSwitchPlan,
  type StorefrontThemeDocument,
} from "@scalius/shared/storefront-theme";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Segmented } from "~/components/ui/segmented";
import { formatDateTime, getLocale, useMessages } from "~/i18n";
import { onlineStoreMessages } from "~/i18n/online-store";
import { themePageMessages } from "~/i18n/theme-page";
import type { ThemeWorkspaceDocument } from "~/lib/api-query-options/online-store";
import { editedDarkColorsReplaced, type appTemplates } from "../theme-library";
import { LookPicture } from "./LookPicture";
import type { LookCard } from "./ThemeLibrary";

export function LookWindow({ look, open, onOpenChange, current, inUseName, draft, offered, designs, sectionName, canEdit, busy, taking, onTake }: {
  look: LookCard;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The look the draft is on, and its name. */
  current: string;
  inUseName: string;
  draft: StorefrontThemeDocument;
  /** The themes of installed apps, and the design the store last had on each theme. */
  offered: ReturnType<typeof appTemplates>;
  designs: ThemeWorkspaceDocument["templateDesigns"];
  sectionName: (section: StorefrontSection) => string;
  canEdit: boolean;
  busy: boolean;
  /** This look is being taken now. */
  taking: boolean;
  onTake: () => void;
}) {
  const t = useMessages(onlineStoreMessages);
  const words = useMessages(themePageMessages);
  const [device, setDevice] = useState<"computer" | "phone">("computer");
  // What taking the look does, as the server will do it: the remembered design back, or the look with the merchant's content carried in.
  const change = useMemo(() => {
    const currentKey = storefrontThemeTemplateKey(draft);
    const app = offered.find((each) => each.key === look.id);
    const template = app ? app.key : storefrontStartTemplate(look.id as StorefrontStartId);
    const start = app ? undefined : look.id as StorefrontStartId;
    const design = template === currentKey ? undefined : designs.find((each) => each.template === template && (!start || each.start === start));
    if (design) return { app, theme: null, plan: storefrontRestoredTemplatePlan(draft, template), savedAt: design.updatedAt };
    // An app theme's own homepage tells its untouched sections and words apart (a built-in one is known).
    const fromTheme = currentKey.includes("/") ? offered.find((each) => each.key === currentKey)?.theme ?? null : undefined;
    const switched = switchStorefrontTemplate(draft, app ? { kind: "app", key: app.key, theme: app.theme } : { kind: "core", key: template as StorefrontTemplateId, start }, { fromTheme });
    return { app, ...switched, savedAt: null };
  }, [look.id, offered, designs, draft]);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{look.name}</DialogTitle>
          <DialogDescription>{look.line}{look.sells ? <><br />{look.sells}</> : null}</DialogDescription>
        </DialogHeader>
        <Segmented aria-label={words("shownAs")} value={device} onValueChange={setDevice} options={[{ value: "computer", label: words("computer") }, { value: "phone", label: words("phone") }]} />
        {/* Clipped, not hidden: a box of a fixed shape that hides gives its row no height in a window that scrolls, and the words would lie on it. */}
        <div data-look-picture className="flex aspect-[16/10] w-full justify-center overflow-clip rounded-xl bg-muted">
          {device === "computer"
            ? <LookPicture id={look.id} name={look.name} tokens={look.tokens} pictures={look.pictures ?? null} eager className="h-full" />
            : <span className="mt-6 block w-2/5 shrink-0 overflow-hidden rounded-t-2xl shadow-card"><LookPicture id={look.id} name={look.name} tokens={look.tokens} pictures={look.pictures ?? null} device="phone" eager className="aspect-[39/78]" /></span>}
        </div>
        <div className="flex flex-col gap-2 text-body text-muted-foreground">
          {look.app ? <p>{words("appFrom", { app: look.app })}</p> : null}
          <p>
            {[
              change.savedAt
                ? words("lookRestores", { time: formatDateTime(new Date(change.savedAt), { dateStyle: "medium", timeStyle: "short" }) })
                : words("lookChanges"),
              ...(change.app && !change.savedAt && change.app.omittedCardFields.length > 0
                ? [words("appTemplateCardFieldsOmitted", { fields: formatList(change.app.omittedCardFields, getLocale()), count: change.app.omittedCardFields.length })] : []),
              ...(change.theme && editedDarkColorsReplaced(draft, change.theme) ? [t("templateRemakesDarkColors")] : []),
            ].join(" ")}
          </p>
          <TemplateSwitchDetails plan={change.plan} current={draft.pages.home} next={change.theme?.pages.home ?? []} from={inUseName} to={look.name} sectionName={sectionName} />
        </div>
        <DialogFooter>
          {canEdit ? (
            <>
              <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>{t("cancel")}</Button>
              <Button type="button" loading={taking} onClick={onTake}>{words(look.id === current ? "lookAgain" : "lookUse")}</Button>
            </>
          ) : <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>{words("close")}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * What taking a look does to the homepage, before the merchant takes it: the
 * sections whose content moves, the ones kept hidden and the ones leaving it.
 */
function TemplateSwitchDetails({ plan, current, next, from, to, sectionName }: {
  plan: StorefrontTemplateSwitchPlan;
  current: readonly StorefrontSection[];
  next: readonly StorefrontSection[];
  /** The theme it leaves and the one it goes to, as their pictures name them. */
  from: string;
  to: string;
  sectionName: (section: StorefrontSection) => string;
}) {
  const editor = useMessages(themePageMessages);
  const locale = getLocale();
  const names = (sections: readonly StorefrontSection[]) => formatList([...new Set(sections.map(sectionName))], locale);
  const byId = (list: readonly StorefrontSection[], ids: readonly string[]) =>
    ids.flatMap((id) => list.filter((section) => section.id === id));
  const moved = byId(current, plan.moved.map((each) => each.from));
  // Sections the switch hides; a restyle of the same template keeps them as they were.
  const hidden = byId(next, plan.kept).filter((section) => section.hidden === true && section.keptFrom !== undefined);
  const leaving = byId(current, plan.left).filter((section) => section.hidden !== true);
  const items: ReactNode[] = [
    moved.length > 0 ? editor("templateSwitchMoved", { sections: names(moved) }) : null,
    hidden.length > 0 ? editor("templateSwitchHidden", { count: hidden.length, name: to, sections: names(hidden) }) : null,
    leaving.length > 0
      ? editor("templateSwitchLeaving", { count: leaving.length, from, sections: names(leaving) }) : null,
  ];
  if (items.every((item) => item === null)) return null;
  return (
    <ul data-template-switch-plan className="list-disc space-y-1 ps-5 text-body text-muted-foreground">
      {items.filter((item) => item !== null).map((item, index) => <li key={index}>{item}</li>)}
    </ul>
  );
}

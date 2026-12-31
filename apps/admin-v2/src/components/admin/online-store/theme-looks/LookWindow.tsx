/**
 * A theme opened from the themes page: how a computer and a phone show it,
 * what it is for, and the one thing there is to decide, what becomes of his
 * homepage. The choices and the one already made are the server's own
 * (`storefrontSwitchHomes`). Loaded once the page stands.
 */
import { useMemo, useState } from "react";
import { formatList } from "@scalius/shared/locale-words";
import {
  storefrontSectionKeptHidden,
  storefrontStartTemplate,
  storefrontSwitchHomes,
  storefrontThemeTemplateKey,
  switchStorefrontTemplate,
  type StorefrontSection,
  type StorefrontStartId,
  type StorefrontSwitchHome,
  type StorefrontTemplateChoice,
  type StorefrontThemeDocument,
} from "@scalius/shared/storefront-theme";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Segmented } from "~/components/ui/segmented";
import { formatDateTime, getLocale, useMessages } from "~/i18n";
import { onlineStoreMessages } from "~/i18n/online-store";
import { themeWindowMessages } from "~/i18n/theme-window";
import { useNamesInLine } from "~/components/admin/apps/ThemeAppParts";
import type { ThemeWorkspaceDocument } from "~/lib/api-query-options/online-store";
import { editedDarkColorsReplaced, type appTemplates } from "../theme-library";
import { LookPicture } from "./LookPicture";
import type { LookCard } from "./ThemeLibrary";

export interface LookWindowProps {
  look: LookCard;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The look the draft is on. */
  current: string;
  draft: StorefrontThemeDocument;
  /** The themes of installed apps, and the design the store last had on each theme. */
  offered: ReturnType<typeof appTemplates>;
  designs: ThemeWorkspaceDocument["templateDesigns"];
  sectionName: (section: StorefrontSection) => string;
  canEdit: boolean;
  busy: boolean;
  /** This look is being taken now. */
  taking: boolean;
  onTake: (home: StorefrontSwitchHome) => void;
}

export function LookWindow({ look, open, onOpenChange, current, draft, offered, designs, sectionName, canEdit, busy, taking, onTake }: LookWindowProps) {
  const t = useMessages(onlineStoreMessages);
  const words = useMessages(themeWindowMessages);
  const names = useNamesInLine();
  const { app, homes, usual, savedAt, taken } = useMemo(() => {
    const found = offered.find((each) => each.key === look.id);
    const start = found ? undefined : look.id as StorefrontStartId;
    const choice: StorefrontTemplateChoice = found ? { kind: "app", key: found.key, theme: found.theme } : { kind: "core", key: storefrontStartTemplate(start!), start };
    const currentKey = storefrontThemeTemplateKey(draft);
    const remembered = designs.find((each) => each.template === choice.key) ?? null;
    // An app theme's own homepage tells its untouched sections and words apart (a built-in one is known).
    const fromTheme = currentKey.includes("/") ? offered.find((each) => each.key === currentKey)?.theme ?? null : undefined;
    const { homes: choices, home } = storefrontSwitchHomes(draft, { key: choice.key, start }, { remembered, fromHome: fromTheme === undefined ? undefined : fromTheme?.sections ?? null });
    return { app: found, homes: choices, usual: home, savedAt: remembered?.updatedAt, taken: switchStorefrontTemplate(draft, choice, { home: "new", fromTheme }).theme };
  }, [look.id, offered, designs, draft]);
  const [chosen, setChosen] = useState<{ look: string; home: StorefrontSwitchHome } | null>(null);
  const home = chosen?.look === look.id && homes.includes(chosen.home) ? chosen.home : usual;
  const label: Record<StorefrontSwitchHome, () => string> = {
    remembered: () => words("home_remembered", { date: formatDateTime(new Date(savedAt!), { day: "numeric", month: getLocale() === "bn" ? "long" : "short" }) }),
    keep: () => words("home_keep"),
    new: () => words("home_new", { name: look.name }),
  };
  const hidden = home === "new" ? taken.pages.home.filter(storefrontSectionKeptHidden) : [];
  const notes = [
    look.app && !look.app.includes(look.name) ? words("appFrom", { app: look.app }) : null,
    home !== "remembered" && app && app.omittedCardFields.length > 0
      ? words("appTemplateCardFieldsOmitted", { fields: formatList(app.omittedCardFields, getLocale()), count: app.omittedCardFields.length }) : null,
    home !== "remembered" && editedDarkColorsReplaced(draft, taken) ? t("templateRemakesDarkColors") : null,
  ].filter((note) => note !== null);
  const picture = { id: look.id, name: look.name, tokens: look.tokens, pictures: look.pictures ?? null, eager: true };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-200" data-look-window={look.id}>
        <DialogHeader>
          <DialogTitle>{look.name}</DialogTitle>
          <DialogDescription>{look.line}{look.sells ? <><br />{look.sells}</> : null}</DialogDescription>
        </DialogHeader>
        {/* Both screens beside each other; on a phone one at a time, his own first, the other a swipe away. */}
        <div role="group" aria-label={`${words("computer")}, ${words("phone")}`} tabIndex={0} data-look-picture className="flex items-end gap-4 overflow-x-auto overscroll-x-contain rounded-xl bg-muted p-3 outline-none [scrollbar-width:none] focus-visible:ring-2 focus-visible:ring-ring max-sm:snap-x max-sm:snap-mandatory sm:justify-center sm:gap-6 sm:px-6 sm:pt-6 sm:pb-0">
          <LookPicture {...picture} className="aspect-[16/10] h-[20dvh] w-auto rounded-lg shadow-card max-sm:order-last max-sm:snap-center sm:h-[min(21rem,38dvh)] sm:rounded-b-none" />
          <LookPicture {...picture} device="phone" className="aspect-[39/72] h-[26dvh] w-auto rounded-xl shadow-card max-sm:mx-auto max-sm:snap-center sm:h-[min(19rem,34dvh)] sm:rounded-b-none" />
        </div>
        {canEdit ? (
          <div className="flex flex-col gap-2" data-look-home={home}>
            {homes.length > 1 ? (
              <>
                <h3 className="text-heading-sm">{words("homeTitle")}</h3>
                <Segmented aria-label={words("homeTitle")} value={home} onValueChange={(next) => setChosen({ look: look.id, home: next })} options={homes.map((value) => ({ value, label: label[value]() }))} />
                <p className="text-body" aria-live="polite">
                  {words(home === "keep" ? "homeKeep" : home === "new" ? "homeNew" : "homeRemembered")}
                  {hidden.length > 0 ? ` ${words("homeHidden", { count: hidden.length, sections: names(hidden.map(sectionName)) })}` : null}
                </p>
              </>
            ) : null}
            <p className="text-body text-muted-foreground">{[words("stays"), ...notes].join(" ")}</p>
          </div>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>{canEdit ? t("cancel") : words("close")}</Button>
          {canEdit ? <Button type="button" loading={taking} onClick={() => onTake(home)}>{words(look.id === current ? "lookAgain" : "lookUse")}</Button> : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The store's icons to choose from: found by typing in English or Bangla, the
 * ones that mean what the words beside the icon say first, then by group. One
 * stop for the Tab key: the arrows move between the icons, Enter takes one.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Ban, ImageIcon, Search } from "lucide-react";
import { STOREFRONT_ICON_GROUPS, STOREFRONT_ICON_NAMES, type StorefrontIconGroup, type StorefrontIconName, type StorefrontIconValue } from "@scalius/shared/storefront-theme";
import { storefrontIconLabel, storefrontIconsFor } from "@scalius/shared/storefront-theme/icon-words";
import { cn } from "@scalius/shared/utils";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { getLocale, useMessages } from "~/i18n";
import { pictureMessages } from "~/i18n/pictures";
import IconDrawing from "./IconDrawing";
import type { IconChoice } from "./IconField";

const ACROSS = 6;
/** At most this many icons are proposed from the words beside the icon: one row. */
const PROPOSED = ACROSS;

export default function IconPicker({ chosen, hint, none, onChoose, onOwn }: {
  chosen: IconChoice;
  hint: string;
  none: boolean;
  onChoose: (value: StorefrontIconValue) => void;
  /** Opens Files for a picture of his own; left out where none can stand here. */
  onOwn?: () => void;
}) {
  const t = useMessages(pictureMessages);
  const language = getLocale();
  const [query, setQuery] = useState("");
  const list = useRef<HTMLDivElement>(null);
  // The window stands before its icons have come, and has nothing to give the focus to: they take it, so that he types
  // at once. A finger is not met by a keyboard it did not ask for.
  useEffect(() => {
    if (window.matchMedia?.("(pointer: fine)").matches) document.getElementById("icon-search")?.focus({ preventScroll: true });
  }, []);
  const groups = useMemo((): Array<{ key: string; name: string; icons: readonly StorefrontIconName[] }> => {
    if (query.trim()) return [{ key: "found", name: "", icons: storefrontIconsFor(query, STOREFRONT_ICON_NAMES) }];
    const proposed = storefrontIconsFor(hint, STOREFRONT_ICON_NAMES, true).slice(0, PROPOSED);
    return [
      ...(proposed.length > 0 ? [{ key: "proposed", name: t("iconSuggested"), icons: proposed }] : []),
      ...(Object.keys(STOREFRONT_ICON_GROUPS) as StorefrontIconGroup[]).map((key) => ({ key, name: t(`iconGroup_${key}`), icons: STOREFRONT_ICON_GROUPS[key] })),
    ];
  }, [query, hint, t]);
  const found = groups.some(({ icons }) => icons.length > 0);
  const name = chosen.source === "store" ? chosen.name : null;
  // The Tab key lands on the chosen icon, else on the first.
  const first = groups.find(({ icons }) => icons.includes(name as StorefrontIconName)) ?? groups[0];
  const stop = first ? `${first.key}/${first.icons.includes(name as StorefrontIconName) ? name : first.icons[0]}` : "";
  const buttons = () => [...list.current?.querySelectorAll<HTMLButtonElement>("[data-icon-choice]") ?? []];
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const all = buttons();
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    const rtl = document.documentElement.dir === "rtl" ? -1 : 1;
    const beside = { ArrowRight: rtl, ArrowLeft: -rtl }[event.key];
    let next: HTMLButtonElement | undefined;
    if (beside) next = all[at + beside];
    else if (event.key === "Home") next = all[0];
    else if (event.key === "End") next = all.at(-1);
    else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      // The nearest one in the next row, whatever group it is in.
      const from = all[at]!.getBoundingClientRect();
      const down = event.key === "ArrowDown";
      const rows = all.map((button) => ({ button, box: button.getBoundingClientRect() })).filter(({ box }) => (down ? box.top > from.top + 4 : box.top < from.top - 4));
      const row = down ? Math.min(...rows.map(({ box }) => box.top)) : Math.max(...rows.map(({ box }) => box.top));
      next = rows.filter(({ box }) => Math.abs(box.top - row) < 4).sort((a, b) => Math.abs(a.box.left - from.left) - Math.abs(b.box.left - from.left))[0]?.button;
      if (!next && !down) { event.preventDefault(); return document.getElementById("icon-search")?.focus(); }
    } else return;
    event.preventDefault();
    next?.focus();
  };
  return (
    <>
      <div className="border-b border-border p-2">
        <Input
          id="icon-search"
          type="search"
          prefix={<Search className="size-4" />}
          value={query}
          placeholder={t("iconSearch")}
          aria-label={t("iconSearch")}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") { event.preventDefault(); buttons()[0]?.focus(); }
            // Enter takes the first that was found.
            if (event.key === "Enter" && query.trim() && groups[0]?.icons[0]) { event.preventDefault(); onChoose({ source: "store", name: groups[0].icons[0] }); }
          }}
        />
      </div>
      {/* The arrows move between the buttons in it. */}
      <div ref={list} onKeyDown={onKeyDown} className="h-72 min-h-0 space-y-3 overflow-y-auto overscroll-contain p-2">
        {found ? null : <p role="status" className="p-2 text-body text-muted-foreground">{t("iconNothing")}</p>}
        {groups.map((group) => (
          <section key={group.key} aria-label={group.name || t("iconSearch")}>
            {group.name ? <h3 className="px-1 pb-1 text-caption text-muted-foreground">{group.name}</h3> : null}
            <div className="grid grid-cols-6 gap-0.5">
              {group.icons.map((each) => {
                const label = storefrontIconLabel(each, language);
                const on = each === name;
                return (
                  <button
                    key={each}
                    type="button"
                    data-icon-choice={each}
                    aria-label={label}
                    aria-pressed={on}
                    title={label}
                    tabIndex={`${group.key}/${each}` === stop ? 0 : -1}
                    onClick={() => onChoose({ source: "store", name: each })}
                    className={cn("grid aspect-square min-h-10 place-items-center rounded-md text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", on && "bg-accent ring-1 ring-foreground")}
                  >
                    <IconDrawing name={each} />
                  </button>
                );
              })}
            </div>
          </section>
        ))}
      </div>
      {none || onOwn ? (
        <div className="flex flex-wrap gap-2 border-t border-border p-2">
          {onOwn ? <Button type="button" variant="outline" size="sm" onClick={onOwn}><ImageIcon aria-hidden="true" />{t("iconOwn")}</Button> : null}
          {none ? <Button type="button" variant="ghost" size="sm" aria-pressed={chosen.source === "none"} onClick={() => onChoose({ source: "none" })}><Ban aria-hidden="true" />{t("iconNone")}</Button> : null}
        </div>
      ) : null}
    </>
  );
}

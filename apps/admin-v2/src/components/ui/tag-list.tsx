/**
 * Chips: how every list of short values is drawn, whether typed (`tag-field.tsx`)
 * or picked. Apart from the typed field, so a screen that only shows choices
 * does not load it.
 */
import { X } from "lucide-react";

import { cn } from "@scalius/shared/utils";
import { useMessages } from "~/i18n";
import { tagFieldMessages } from "~/i18n/tag-field";

/** A longer chip keeps its end in view too: "https://chat.exam…ple.com". */
const CUT_FROM = 22;
const TAIL = 11;
/** From this many values on, the list says how many it holds, and a field's text takes a line of its own. */
export const MANY = 9;
/** Four rows of chips on a phone, seven with a mouse; more scroll. */
export const ROWS = "max-h-52 overflow-y-auto sm:pointer-fine:max-h-56";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** A chip's words: whole on hover and to a screen reader, cut in the middle when long. */
function ChipText({ text, full = text }: { text: string; full?: string }) {
  const units = Array.from(graphemes.segment(text), (part) => part.segment);
  const cut = units.length > CUT_FROM;
  if (!cut && full === text) return <span dir="auto" title={full} className="min-w-0 truncate">{text}</span>;
  return (
    <span dir="auto" title={full} className="flex min-w-0 overflow-hidden">
      <span aria-hidden="true" className="truncate">{cut ? units.slice(0, -TAIL).join("") : text}</span>
      {cut ? <span aria-hidden="true" className="shrink-0 whitespace-pre">{units.slice(-TAIL).join("")}</span> : null}
      <span className="sr-only">{full}</span>
    </span>
  );
}

export interface TagItem {
  /** What `onRemove` is given. */
  id: string;
  label: string;
  /** The whole value, when the label is a shorter form of it. */
  full?: string;
}

export function Chips({ items, disabled, marked, tabbable = true, onRemove, onPick }: {
  items: readonly TagItem[];
  disabled?: boolean;
  marked?: number | null;
  /** False where the arrows reach the chips, so Tab does not stop on each. */
  tabbable?: boolean;
  onRemove?: (index: number) => void;
  onPick?: (index: number) => void;
}) {
  const t = useMessages(tagFieldMessages);
  return items.map((item, index) => (
    <li
      key={`${index}:${item.id}`}
      data-marked={marked === index || undefined}
      className={cn("flex min-h-7 min-w-0 max-w-full items-center rounded-lg bg-secondary ps-2 text-body text-secondary-foreground data-marked:ring-2 data-marked:ring-ring sm:max-w-72", !onRemove && "pe-2")}
      onClick={onPick ? () => onPick(index) : undefined}
    >
      <ChipText text={item.label} full={item.full} />
      {onRemove ? (
        <button
          type="button"
          tabIndex={tabbable ? undefined : -1}
          disabled={disabled}
          aria-label={t("remove", { name: item.full ?? item.label })}
          className="inline-flex h-11 w-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-secondary-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 sm:pointer-fine:size-7"
          onClick={(event) => {
            event.stopPropagation();
            onRemove(index);
          }}
        >
          <X aria-hidden="true" className="size-4" />
        </button>
      ) : null}
    </li>
  ));
}

/** Values as chips: those chosen in a picker, or ones this person may only read. */
export function TagList({ items, label, disabled, emptyText, id, onRemove }: {
  items: readonly TagItem[];
  /** Names the list for screen readers. */
  label: string;
  disabled?: boolean;
  /** Said when there are none; nothing is drawn without it. */
  emptyText?: string;
  id?: string;
  onRemove?: (id: string) => void;
}) {
  const t = useMessages(tagFieldMessages);
  if (items.length === 0) return emptyText ? <p id={id} className="text-body text-muted-foreground">{emptyText}</p> : null;
  return (
    <div id={id} data-slot="tag-list" className="flex min-w-0 flex-col gap-1">
      <ul aria-label={label} className={cn("flex flex-wrap gap-1 p-0.5", ROWS)}>
        <Chips items={items} disabled={disabled} onRemove={onRemove && ((index) => onRemove(items[index]!.id))} />
      </ul>
      {items.length >= MANY ? <p className="text-body text-muted-foreground">{t("count", { count: items.length })}</p> : null}
    </div>
  );
}

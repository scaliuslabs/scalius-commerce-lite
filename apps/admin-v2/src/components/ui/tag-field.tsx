/**
 * The one field for a list of short values (words, addresses, e-mails, codes).
 * Values wrap in one box as chips (`tag-list.tsx`); Enter, a comma or leaving
 * the field adds what is typed, a pasted list adds each entry, and text that is
 * not a value stays with the reason under it.
 * Backspace in the empty field (or the arrows) selects a chip, Backspace again
 * removes it: the focus stays in the text, so a phone's keyboard stays open.
 * What parts and reads entries is `tag-values.ts`.
 */
import {
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type InputHTMLAttributes,
  type KeyboardEvent,
  type Ref,
} from "react";
import { flushSync } from "react-dom";

import { cn } from "@scalius/shared/utils";
import { useMessages } from "~/i18n";
import { tagFieldMessages } from "~/i18n/tag-field";
import { FieldContext, useFieldControl } from "./field-context";
import { Chips, MANY, ROWS, TagList } from "./tag-list";
import { addTags, joinTags, splitTags, type TagRules } from "./tag-values";

export interface TagFieldHandle {
  /** Turns the text still in the field into values now (a dialog's Apply); `rejected` when some of it is not one. */
  flush: () => { values: string[]; rejected: boolean };
  clear: () => void;
}

type Note = { tone: "error" | "help"; text: string };

/**
 * Leaving the field adds what is typed, and a new chip may make the box taller.
 * When a press took the focus (a dialog's Save under the field), `hold` keeps
 * the picture as it was until that press has become its click, so nothing moves
 * from under the pointer. The values themselves are added at once.
 */
function useStillUnderPress<T>() {
  const [still, setStill] = useState<T | null>(null);
  const pressing = useRef(false);
  useEffect(() => {
    let late: ReturnType<typeof setTimeout> | undefined;
    const released = (after: number) => {
      clearTimeout(late);
      late = setTimeout(() => {
        pressing.current = false;
        setStill(null);
      }, after);
    };
    const down = () => {
      clearTimeout(late);
      pressing.current = true;
    };
    // A touch gives its focus change after the finger lifts; a press dragged away gives no click.
    const up = () => released(400);
    const done = () => released(0);
    const events = [["pointerdown", down], ["pointerup", up], ["pointercancel", done], ["click", done]] as const;
    for (const [name, listener] of events) document.addEventListener(name, listener, true);
    return () => {
      clearTimeout(late);
      for (const [name, listener] of events) document.removeEventListener(name, listener, true);
    };
  }, []);
  return { still, hold: (picture: T) => { if (pressing.current) setStill(() => picture); } };
}

interface TagFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "max" | "size"> {
  value: readonly string[];
  onChange: (values: string[]) => void;
  /** Names the list of values for screen readers: the field's label. */
  label: string;
  /** What parts typed text and what an entry becomes. */
  rules?: TagRules;
  max?: number;
  /** Said for a read-only field with no values. */
  emptyText?: string;
  /** A line about the text while it is typed. */
  preview?: (text: string) => Note | null;
  /** Finishes the typed text on Enter (an existing tag it starts). */
  complete?: (text: string) => string;
  onTextChange?: (text: string) => void;
  handle?: Ref<TagFieldHandle>;
}

export function TagField({ value, onChange, label, rules = {}, max = Infinity, emptyText = "—", preview, complete, onTextChange, handle, ...rest }: TagFieldProps) {
  const t = useMessages(tagFieldMessages);
  const { readOnly, disabled, placeholder, onBlur, onFocus, onKeyDown, ...input } = useFieldControl(rest);
  const report = useContext(FieldContext)?.report;
  const [text, setTextState] = useState("");
  const [note, setNote] = useState<Note | null>(null);
  const [picked, setMarked] = useState<number | null>(null);
  const { still, hold } = useStillUnderPress<{ value: readonly string[]; text: string; note: Note | null }>();
  const view = still ?? { value, text, note };
  const marked = still === null && picked !== null && picked < value.length ? picked : null;
  const list = useRef<HTMLUListElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const shown = (entry: string) => rules.show?.(entry) ?? entry;

  const setText = (next: string) => {
    setTextState(next);
    onTextChange?.(next);
  };

  const commit = (raw: string): { values: string[]; rejected: boolean } => {
    setMarked(null);
    if (!raw.trim()) {
      setText("");
      return { values: [...value], rejected: false };
    }
    const added = addTags(value, raw, rules, max);
    const taken = added.values.length !== value.length;
    if (taken) onChange(added.values);
    const left = [...added.rejected.map((entry) => entry.entry), ...added.over];
    const problem = added.rejected[0]?.problem ?? (added.over.length > 0 ? t("limit", { count: max }) : undefined);
    setNote(problem ? { tone: "error", text: problem }
      : added.repeated.length > 0 ? { tone: "help", text: t("repeated", { value: shown(added.repeated[0]!) }) } : null);
    // Nothing taken: the text stays as typed. Otherwise only what could not be taken stays.
    setText(left.length === 0 ? "" : !taken && added.repeated.length === 0 ? raw : joinTags(left, rules.separator));
    return { values: added.values, rejected: left.length > 0 };
  };
  useImperativeHandle(handle, () => ({
    flush: () => commit(text),
    clear: () => {
      setText("");
      setNote(null);
    },
  }));

  const remove = (index: number) => {
    onChange(value.filter((_, at) => at !== index));
    setMarked(null);
    setNote(null);
  };

  const type = (next: string) => {
    setNote(null);
    setMarked(null);
    // A typed separator that would still part "…000" after it is meant, not a number's digit group.
    if (splitTags(`${next}000`, rules.separator).length > splitTags(next, rules.separator).length) commit(next);
    else setText(next);
  };

  const paste = (event: ClipboardEvent<HTMLInputElement>) => {
    const { value: typed, selectionStart, selectionEnd } = event.currentTarget;
    const next = typed.slice(0, selectionStart ?? typed.length) + event.clipboardData.getData("text") + typed.slice(selectionEnd ?? typed.length);
    // A list: a one-line input would drop its line breaks, so it is read here.
    if (splitTags(next, rules.separator).length < 2) return;
    event.preventDefault();
    commit(next);
  };

  const keys = (event: KeyboardEvent<HTMLInputElement>) => {
    onKeyDown?.(event);
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      // The page's save shortcut follows: what is typed goes with it.
      if (text.trim()) flushSync(() => { commit(text); });
      return;
    }
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") {
      // Enter adds; it never submits the form around the field.
      event.preventDefault();
      commit(complete?.(text) ?? text);
      return;
    }
    const element = event.currentTarget;
    const rtl = getComputedStyle(element).direction === "rtl";
    const back = rtl ? "ArrowRight" : "ArrowLeft";
    const forward = rtl ? "ArrowLeft" : "ArrowRight";
    const last = value.length - 1;
    const erase = event.key === "Backspace" || event.key === "Delete";
    let next: number | null | undefined;
    if (marked !== null) {
      if (erase) {
        // A held key removes one, never the whole list.
        if (!event.repeat) remove(marked);
      } else if (event.key === back) next = Math.max(0, marked - 1);
      else if (event.key === forward) next = marked === last ? null : marked + 1;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = last;
      else return;
    } else if (last >= 0 && ((event.key === "Backspace" && text === "") || (event.key === back && element.selectionStart === 0 && element.selectionEnd === 0))) {
      next = event.repeat ? undefined : last;
    } else return;
    event.preventDefault();
    if (next !== undefined) setMarked(next);
  };

  const typing = preview?.(view.text) ?? null;
  const problem = view.note?.tone === "error" ? view.note.text : typing?.tone === "error" ? typing.text : undefined;
  const help = marked !== null ? t("marked", { name: value[marked]! })
    : view.note?.tone === "help" ? view.note.text : typing?.tone === "help" ? typing.text : undefined;
  useLayoutEffect(() => {
    if (!report) return;
    report(problem);
    return () => report(undefined);
  }, [report, problem]);

  // A value added is in view, and so is the selected chip as the arrows move.
  const count = useRef(value.length);
  useLayoutEffect(() => {
    if (value.length > count.current && list.current && document.activeElement === field.current) list.current.scrollTop = list.current.scrollHeight;
    count.current = value.length;
  }, [value.length]);
  useLayoutEffect(() => {
    if (marked !== null) list.current?.querySelector("[data-marked]")?.scrollIntoView?.({ block: "nearest" });
  }, [marked]);

  const items = view.value.map((entry) => ({ id: entry, label: shown(entry), full: entry }));
  if (readOnly) return <TagList id={input.id} items={items} label={label} emptyText={emptyText} />;
  const helpId = `${input.id}-values-note`;
  const invalid = problem !== undefined || Boolean(input["aria-invalid"] && input["aria-invalid"] !== "false");
  // Many chips scroll above the text, which stays on screen.
  const many = view.value.length >= MANY;
  const counted = many || view.value.length >= max;

  return (
    <div data-slot="tag-field" className="flex min-w-0 flex-col gap-1">
      <div
        data-invalid={invalid || undefined}
        data-disabled={disabled || undefined}
        className={cn(
          "flex w-full min-w-0 gap-1 rounded-lg border border-input bg-card px-1 hover:border-muted-foreground focus-within:border-ring focus-within:ring-1 focus-within:ring-ring data-disabled:bg-muted data-disabled:opacity-60 data-invalid:border-destructive data-invalid:bg-critical-surface",
          many ? "flex-col" : "flex-wrap items-center",
          view.value.length > 0 && "py-0.5",
        )}
        onMouseDown={(event) => {
          if (event.target === field.current) return;
          // A press inside the box never takes the focus out of the text (nor closes a phone's keyboard).
          event.preventDefault();
          if (!(event.target as Element).closest("button")) field.current?.focus();
        }}
      >
        {view.value.length > 0 ? (
          <ul ref={list} aria-label={label} className={many ? cn("flex flex-wrap gap-1 p-0.5", ROWS) : "contents"}>
            <Chips items={items} disabled={disabled} marked={marked} tabbable={false} onRemove={remove} onPick={setMarked} />
          </ul>
        ) : null}
        <input
          type="text"
          autoComplete="off"
          enterKeyHint="enter"
          {...input}
          ref={field}
          value={view.text}
          disabled={disabled}
          placeholder={view.value.length >= max ? t("limit", { count: max }) : placeholder}
          aria-invalid={invalid || undefined}
          aria-describedby={[input["aria-describedby"], help ? helpId : null].filter(Boolean).join(" ") || undefined}
          // One control tall with the box's border, which it sits over.
          className={cn("-my-px h-11 min-w-32 bg-transparent px-2 text-body-lg text-foreground placeholder:text-muted-foreground focus-visible:outline-none disabled:cursor-not-allowed sm:text-body sm:pointer-fine:h-9", many ? "w-full" : "flex-1")}
          onChange={(event) => type(event.target.value)}
          onPaste={paste}
          onKeyDown={keys}
          onFocus={onFocus}
          onBlur={(event) => {
            if (text.trim()) hold({ value, text, note });
            commit(text);
            onBlur?.(event);
          }}
        />
      </div>
      {!report && problem ? <p data-slot="field-error" role="alert" className="text-body text-destructive">{problem}</p> : null}
      <div className={cn("flex flex-wrap items-baseline gap-x-3", !help && !counted && "sr-only")}>
        <p id={helpId} aria-live="polite" className="min-w-0 break-words text-body text-muted-foreground">{help}</p>
        {counted ? (
          <p data-tag-count="" className="ms-auto text-body text-muted-foreground">
            {max === Infinity ? t("count", { count: view.value.length }) : t("countOf", { count: view.value.length, max })}
          </p>
        ) : null}
      </div>
    </div>
  );
}

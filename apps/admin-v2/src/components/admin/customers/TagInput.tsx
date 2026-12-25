import { useImperativeHandle, useState, type KeyboardEvent, type Ref } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import { CUSTOMER_TAG_MAX_LENGTH, normalizeCustomerTag } from "@scalius/shared/customer-marketing";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { useDebounce } from "~/hooks/use-debounce";
import { useMessages } from "~/i18n";
import { customersMessages } from "~/i18n/customers";
import { customerTagsQueryOptions } from "~/lib/api-query-options/customers";
import { addTypedTags } from "./tag-input";

/** Suggestions shown under the field. */
const SUGGESTIONS = 8;

export interface TagInputHandle {
  /**
   * Turns text still in the field into tags now and returns the whole list (a
   * dialog's Apply calls it); `rejected` when some of it can't be a tag (too
   * long), which then stays in the field with its reason.
   */
  flush: () => { tags: string[]; rejected: boolean };
}

interface TagInputProps {
  id: string;
  value: readonly string[];
  onChange: (tags: string[]) => void;
  /** At most this many tags (50 on a customer, 10 in one bulk change). */
  max: number;
  disabled?: boolean;
  /** Offer tags already in use (most used first, narrowed by what is typed). */
  suggest?: boolean;
  /**
   * A filter on tags customers already have (a segment): Enter takes the
   * existing tag the typed text starts, so "whole" + Enter is "wholesale".
   */
  preferExisting?: boolean;
  /** Whether text is typed but not yet a tag (it becomes one when the field is left). */
  onPendingTextChange?: (pending: boolean) => void;
  handle?: Ref<TagInputHandle>;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean;
}

/**
 * Customer tags as chips: type a tag and press Enter or a comma (or paste
 * "vip, wholesale"); Backspace in the empty field removes the last one. Tags
 * are normalised as stored (lower-case, single spaces), at most 40 characters,
 * and the field says so while typing: how a tag will be saved, and a tag that
 * is too long stays in the field with its length instead of being dropped.
 */
export function TagInput({
  id,
  value,
  onChange,
  max,
  disabled = false,
  suggest = true,
  preferExisting = false,
  onPendingTextChange,
  handle,
  ...aria
}: TagInputProps) {
  const t = useMessages(customersMessages);
  const [text, setTextState] = useState("");
  const setText = (next: string) => {
    setTextState(next);
    onPendingTextChange?.(next.trim() !== "");
  };
  const [problem, setProblem] = useState<string | null>(null);
  // Suggestions appear once the field is used and then stay, so a click on one never moves.
  const [engaged, setEngaged] = useState(false);
  const query = useDebounce(text.trim(), 250);
  const suggestions = useQuery({
    ...customerTagsQueryOptions(query),
    enabled: suggest && engaged && !disabled,
    placeholderData: keepPreviousData,
  });
  const offered = (suggestions.data?.tags ?? [])
    .filter((entry) => !value.includes(entry.tag))
    .slice(0, SUGGESTIONS);
  const full = value.length >= max;
  // The suggestions answer what is in the field now (not a slower, earlier query).
  const freshSuggestions = suggestions.data && query === text.trim() && !suggestions.isPlaceholderData
    ? suggestions.data.tags.map((entry) => entry.tag)
    : null;

  const commit = (typed: string): { tags: string[]; rejected: boolean } => {
    if (!typed.trim()) {
      setText("");
      return { tags: [...value], rejected: false };
    }
    const result = addTypedTags(value, typed, max);
    if (result.tags.length !== value.length) onChange(result.tags);
    setProblem(
      result.invalid.length > 0
        ? t("tagTooLong", { count: CUSTOMER_TAG_MAX_LENGTH })
        : result.overflow ? t("tagLimit", { count: max }) : null,
    );
    // A tag too long to save stays in the field to shorten, never silently dropped.
    setText(result.invalid.join(", "));
    return { tags: result.tags, rejected: result.invalid.length > 0 };
  };
  useImperativeHandle(handle, () => ({ flush: () => commit(text) }));

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" || event.key === ",") {
      // Enter adds the tag; it never submits the page's form.
      event.preventDefault();
      const typedNow = normalizeCustomerTag(text);
      const completion = preferExisting && event.key === "Enter" && typedNow && !text.includes(",") && freshSuggestions
        && !freshSuggestions.includes(typedNow)
        ? freshSuggestions.find((tag) => tag.startsWith(typedNow) && !value.includes(tag))
        : undefined;
      commit(completion ?? text);
    } else if (event.key === "Backspace" && text === "" && value.length > 0) {
      onChange(value.slice(0, -1));
      setProblem(null);
    }
  };

  // What the typed text becomes, said before it is added: too long (with its length), or saved as its lower-case form.
  const typed = text.includes(",") ? "" : text.trim();
  const typedLength = [...typed.normalize("NFC")].length;
  const typedTag = typed ? normalizeCustomerTag(typed) : null;
  const note = problem ? null
    : typed && typedTag === null ? { tone: "error" as const, text: t("tagTooLongNow", { length: typedLength, count: CUSTOMER_TAG_MAX_LENGTH }) }
      : typedTag && typedTag !== typed ? { tone: "help" as const, text: t("tagSavedAs", { tag: typedTag }) }
        : null;
  const describedBy = [aria["aria-describedby"], problem ? `${id}-problem` : null, note ? `${id}-note` : null].filter(Boolean).join(" ") || undefined;

  return (
    <div className="space-y-2">
      {value.length > 0 ? (
        <ul className="flex flex-wrap gap-1.5" aria-label={t("tags")}>
          {value.map((tag) => (
            <li key={tag} className="flex min-w-0 items-center gap-1 rounded-lg bg-secondary py-0.5 ps-2 text-body">
              <span className="min-w-0 break-words">{tag}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                disabled={disabled}
                aria-label={t("removeTag", { tag })}
                onClick={() => {
                  onChange(value.filter((other) => other !== tag));
                  setProblem(null);
                }}
              >
                <X aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <Input
        id={id}
        value={text}
        disabled={disabled || full}
        placeholder={full ? t("tagLimit", { count: max }) : t("addTag")}
        autoComplete="off"
        enterKeyHint="enter"
        aria-describedby={describedBy}
        aria-invalid={Boolean(problem) || note?.tone === "error" || aria["aria-invalid"] || undefined}
        onFocus={() => setEngaged(true)}
        onChange={(event) => {
          const next = event.target.value;
          // A pasted list adds every complete part and keeps the last one being typed.
          if (next.includes(",")) {
            const parts = next.split(",");
            const last = parts.pop() ?? "";
            // Once the list is full the rest can't be added either: say so rather than keep it in a closed field.
            const fills = addTypedTags(value, parts.join(","), max).tags.length >= max;
            commit(fills ? next : parts.join(","));
            if (!fills) setText(last);
          } else {
            setText(next);
            if (problem) setProblem(null);
          }
        }}
        onKeyDown={onKeyDown}
        onBlur={() => commit(text)}
      />
      {problem ? (
        <p id={`${id}-problem`} data-slot="field-error" role="alert" className="text-body text-destructive">{problem}</p>
      ) : note ? (
        <p id={`${id}-note`} aria-live="polite" className={note.tone === "error" ? "text-body text-destructive" : "text-body text-muted-foreground"}>{note.text}</p>
      ) : null}
      {suggest && offered.length > 0 && !full && !disabled ? (
        // Labelled apart from the chosen tags above, so a suggestion never reads as already added.
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <span id={`${id}-suggested`} className="text-body text-muted-foreground">{t("suggestedTags")}</span>
        <ul className="flex flex-wrap gap-1.5" aria-labelledby={`${id}-suggested`}>
          {offered.map((entry) => (
            <li key={entry.tag}>
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={t("addTagNamed", { tag: entry.tag })}
                // Keeps focus in the field, so leaving it doesn't first add the half-typed text.
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  onChange([...value, entry.tag].slice(0, max));
                  setText("");
                  setProblem(null);
                }}
              >
                <Plus aria-hidden="true" />
                {entry.tag}
              </Button>
            </li>
          ))}
        </ul>
        </div>
      ) : null}
    </div>
  );
}

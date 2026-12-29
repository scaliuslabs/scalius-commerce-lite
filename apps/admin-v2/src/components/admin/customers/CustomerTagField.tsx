import { useImperativeHandle, useRef, useState, type Ref } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { CUSTOMER_TAG_MAX_LENGTH, normalizeCustomerTag } from "@scalius/shared/customer-marketing";
import { Button } from "~/components/ui/button";
import { LateTagField } from "~/components/ui/late-tag-field";
import type { TagFieldHandle } from "~/components/ui/tag-field";
import type { TagRules } from "~/components/ui/tag-values";
import { useDebounce } from "~/hooks/use-debounce";
import { useMessages } from "~/i18n";
import { customersMessages } from "~/i18n/customers";
import { customerTagsQueryOptions } from "~/lib/api-query-options/customers";

/** Suggestions shown under the field. */
const SUGGESTIONS = 8;

interface CustomerTagFieldProps {
  id: string;
  value: readonly string[];
  onChange: (tags: string[]) => void;
  /** At most this many tags (50 on a customer, 10 in one bulk change). */
  max: number;
  disabled?: boolean;
  readOnly?: boolean;
  /** Offer tags already in use (most used first, narrowed by what is typed). */
  suggest?: boolean;
  /**
   * A filter on tags customers already have (a segment): Enter takes the
   * existing tag the typed text starts, so "whole" + Enter is "wholesale".
   */
  preferExisting?: boolean;
  /** Whether text is typed but not yet a tag (it becomes one when the field is left). */
  onPendingTextChange?: (pending: boolean) => void;
  handle?: Ref<TagFieldHandle>;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean;
}

/**
 * Customer tags: a `TagField` that reads a tag as it is stored (lower-case,
 * single spaces, at most 40 characters), says so while typing, and offers the
 * tags already in use.
 */
export function CustomerTagField({ value, onChange, max, suggest = true, preferExisting = false, onPendingTextChange, handle, ...props }: CustomerTagFieldProps) {
  const t = useMessages(customersMessages);
  const [text, setText] = useState("");
  // Suggestions appear once the field is used and then stay, so a click on one never moves.
  const [engaged, setEngaged] = useState(false);
  const field = useRef<TagFieldHandle>(null);
  // Before the field has loaded nothing was typed into it.
  useImperativeHandle(handle, () => ({
    flush: () => field.current?.flush() ?? { values: [...value], rejected: false },
    clear: () => field.current?.clear(),
  }));
  const query = useDebounce(text.trim(), 250);
  const active = !props.disabled && !props.readOnly;
  const suggestions = useQuery({
    ...customerTagsQueryOptions(query),
    enabled: suggest && engaged && active,
    placeholderData: keepPreviousData,
  });
  const offered = (suggestions.data?.tags ?? [])
    .filter((entry) => !value.includes(entry.tag))
    .slice(0, SUGGESTIONS);
  // The suggestions answer what is in the field now (not a slower, earlier query).
  const fresh = suggestions.data && query === text.trim() && !suggestions.isPlaceholderData
    ? suggestions.data.tags.map((entry) => entry.tag)
    : null;

  const rules: TagRules = {
    read: (entry) => {
      const tag = normalizeCustomerTag(entry);
      return tag === null ? { problem: t("tagTooLong", { count: CUSTOMER_TAG_MAX_LENGTH }) } : { value: tag };
    },
  };
  /** What the typed text becomes, said before it is added: too long (with its length), or saved as its lower-case form. */
  const preview = (raw: string) => {
    const typed = raw.includes(",") ? "" : raw.trim();
    if (!typed) return null;
    const tag = normalizeCustomerTag(typed);
    if (tag === null) return { tone: "error" as const, text: t("tagTooLongNow", { length: [...typed.normalize("NFC")].length, count: CUSTOMER_TAG_MAX_LENGTH }) };
    return tag === typed ? null : { tone: "help" as const, text: t("tagSavedAs", { tag }) };
  };
  const complete = (raw: string) => {
    const typed = normalizeCustomerTag(raw);
    if (!typed || raw.includes(",") || !fresh || fresh.includes(typed)) return raw;
    return fresh.find((tag) => tag.startsWith(typed) && !value.includes(tag)) ?? raw;
  };

  return (
    <div className="space-y-2">
      <LateTagField
        {...props}
        value={value}
        onChange={onChange}
        label={t("tags")}
        rules={rules}
        max={max}
        emptyText={t("noTagsYet")}
        placeholder={t("addTag")}
        preview={preview}
        complete={preferExisting ? complete : undefined}
        onTextChange={(next) => {
          setText(next);
          onPendingTextChange?.(next.trim() !== "");
        }}
        handle={field}
        onFocus={() => setEngaged(true)}
      />
      {suggest && offered.length > 0 && value.length < max && active ? (
        // Labelled apart from the chosen tags above, so a suggestion never reads as already added.
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
          <span id={`${props.id}-suggested`} className="text-body text-muted-foreground">{t("suggestedTags")}</span>
          <ul className="flex flex-wrap gap-1.5" aria-labelledby={`${props.id}-suggested`}>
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
                    field.current?.clear();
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

import { useRef } from "react";
import { CUSTOMER_TAG_MAX_LENGTH, CUSTOMER_TAGS_PER_CUSTOMER_MAX, CUSTOMER_TAGS_PER_REQUEST_MAX } from "@scalius/shared/customer-marketing";
import { Card, CardContent, CardHeader, CardTitle } from "~/components/ui/card";
import { Badge } from "~/components/ui/badge";
import { Field } from "~/components/ui/field";
import { SaveNeedsFixes, SaveNotCompleted, useSaveBar } from "~/components/admin/shared/SaveBar";
import { useRecordDraft } from "~/hooks/use-record-draft";
import { useMessages } from "~/i18n";
import { customersMessages } from "~/i18n/customers";
import { TagInput, type TagInputHandle } from "./TagInput";

type TagChange = { add: string[] } | { remove: string[] };

/**
 * The tags of one customer or order, saved with the page's save bar. A save
 * names the tags added and taken off here, so one a colleague or an app put on
 * meanwhile stays; tags have no version, and need none.
 */
export function TagsCard({ id, tags: loaded, canEdit, suggest, change, reread }: {
  /** Of the field ("customer-tags"). */
  id: string;
  tags: readonly string[];
  canEdit: boolean;
  suggest?: boolean;
  /** Sends one change, at most `CUSTOMER_TAGS_PER_REQUEST_MAX` tags. */
  change: (change: TagChange) => Promise<unknown>;
  /** Refreshes the page's record; resolves with its tags as stored. */
  reread: () => Promise<readonly string[]>;
}) {
  const t = useMessages(customersMessages);
  const input = useRef<TagInputHandle>(null);
  const { draft, setDraft, entry } = useRecordDraft({ tags: loaded }, {
    // One by one, so two people's tags never meet as one value.
    toDraft: (from) => ({ tags: Object.fromEntries(from!.tags.map((tag) => [tag, tag])) as Record<string, string> }),
    send: async (_draft, from) => {
      // Text still in the field is a tag too; one too long to be a tag stays there, and says so.
      const { tags, rejected } = input.current!.flush();
      if (rejected) throw new SaveNeedsFixes();
      const send = async (list: string[], toChange: (part: string[]) => TagChange) => {
        for (let at = 0; at < list.length; at += CUSTOMER_TAGS_PER_REQUEST_MAX) await change(toChange(list.slice(at, at + CUSTOMER_TAGS_PER_REQUEST_MAX)));
      };
      const added = tags.filter((tag) => !from!.tags.includes(tag));
      // Off first: a full list has room for the new ones.
      await send(from!.tags.filter((tag) => !tags.includes(tag)), (remove) => ({ remove }));
      await send(added, (add) => ({ add }));
      // The API leaves out tags that would pass the limit without refusing.
      const stored = await reread();
      if (added.some((tag) => !stored.includes(tag))) throw new SaveNotCompleted(t("tagLimit", { count: CUSTOMER_TAGS_PER_CUSTOMER_MAX }));
    },
  });
  const tags = Object.values(draft.tags).filter(Boolean);
  useSaveBar({ ...entry, label: t("tags"), dirty: canEdit && entry.dirty, locked: !canEdit });

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("tags")}</CardTitle>
      </CardHeader>
      <CardContent>
        {canEdit ? (
          <Field id={id} label={t("addTag")} hideLabel help={t("tagsHelp", { count: CUSTOMER_TAG_MAX_LENGTH })}>
            <TagInput
              id={id}
              value={tags}
              onChange={(next) => setDraft({ tags: Object.fromEntries(next.map((tag) => [tag, tag])) })}
              handle={input}
              max={CUSTOMER_TAGS_PER_CUSTOMER_MAX}
              suggest={suggest}
              aria-describedby={`${id}-help`}
            />
          </Field>
        ) : loaded.length > 0 ? (
          <ul aria-label={t("tags")} className="flex flex-wrap gap-1.5">
            {loaded.map((tag) => <li key={tag} className="min-w-0 max-w-full"><Badge variant="secondary" className="max-w-full whitespace-normal break-words">{tag}</Badge></li>)}
          </ul>
        ) : <p className="text-body text-muted-foreground">{t("noTagsYet")}</p>}
      </CardContent>
    </Card>
  );
}

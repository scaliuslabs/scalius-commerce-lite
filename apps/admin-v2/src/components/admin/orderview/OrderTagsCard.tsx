import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { CUSTOMER_TAG_MAX_LENGTH, CUSTOMER_TAGS_PER_CUSTOMER_MAX } from "@scalius/shared/customer-marketing";
import { Card, CardContent, CardHeader, CardTitle } from "~/components/ui/card";
import { Badge } from "~/components/ui/badge";
import { Field } from "~/components/ui/field";
import { useSaveBar, SaveNeedsFixes } from "~/components/admin/shared/SaveBar";
import { TagInput, type TagInputHandle } from "~/components/admin/customers/TagInput";
import { sameTags } from "~/components/admin/customers/tag-input";
import { saveOrderTags } from "~/lib/api-mutations/order-tags";
import { queryKeys } from "~/lib/query-keys";
import { useMessages } from "~/i18n";
import { customersMessages } from "~/i18n/customers";

/** The order's tags, saved with the page's save bar as a customer's are. */
export function OrderTagsCard({ orderId, tags: loaded, canEdit }: { orderId: string; tags: readonly string[]; canEdit: boolean }) {
  const t = useMessages(customersMessages);
  const queryClient = useQueryClient();
  const [saved, setSaved] = useState<string[]>(() => [...loaded]);
  const [tags, setTags] = useState<string[]>(() => [...loaded]);
  const input = useRef<TagInputHandle>(null);
  const dirty = canEdit && !sameTags(tags, saved);

  // A fresh read replaces the tags only while there are no edits.
  const loadedKey = loaded.join("\n");
  useEffect(() => {
    if (dirty) return;
    setSaved([...loaded]);
    setTags([...loaded]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadedKey]);

  useSaveBar({
    label: t("tags"),
    dirty,
    locked: !canEdit,
    save: async () => {
      // Text still in the field is a tag too; one too long to be a tag stays there, and says so.
      const { tags: sent, rejected } = input.current?.flush() ?? { tags, rejected: false };
      if (rejected) throw new SaveNeedsFixes();
      const stored = await saveOrderTags(orderId, sent);
      setSaved(stored);
      setTags((current) => (sameTags(current, sent) ? stored : current));
      void queryClient.invalidateQueries({ queryKey: queryKeys.orders.detail(orderId) });
    },
    discard: () => setTags(saved),
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("tags")}</CardTitle>
      </CardHeader>
      <CardContent>
        {canEdit ? (
          <Field id="order-tags" label={t("addTag")} hideLabel help={t("tagsHelp", { count: CUSTOMER_TAG_MAX_LENGTH })}>
            <TagInput id="order-tags" value={tags} onChange={setTags} handle={input} max={CUSTOMER_TAGS_PER_CUSTOMER_MAX} suggest={false} aria-describedby="order-tags-help" />
          </Field>
        ) : (
          <ul aria-label={t("tags")} className="flex flex-wrap gap-1.5">
            {loaded.map((tag) => <li key={tag} className="min-w-0 max-w-full"><Badge variant="secondary" className="max-w-full whitespace-normal break-words">{tag}</Badge></li>)}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

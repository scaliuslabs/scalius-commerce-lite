import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "~/components/ui/button";
import { Field } from "~/components/ui/field";
import { NumberInput } from "~/components/ui/number-input";
import { formatNumber, useMessages } from "~/i18n";
import { inventoryMessages } from "~/i18n/inventory";
import { resourceMessages } from "~/i18n/resource";
import { homeLowStockQueryOptions } from "~/lib/api-query-options/dashboard-home";
import { queryKeys } from "~/lib/query-keys";
import { toast } from "~/lib/toast";
import { useCommand } from "~/lib/use-command";

const ALERT_LEVEL_MAX = 1_000_000;

interface AlertLevelFormProps {
  id: string;
  label: string;
  help: string;
  level: number | null;
  /** What an empty field falls back to, shown in it. */
  fallback?: number | null;
  write: (level: number | null) => Promise<unknown>;
  savedText: string;
  failedText: string;
  onClose: () => void;
}

/** "Alert when [n] or fewer are available": the store's own level, or one variant's. */
export function AlertLevelForm({ id, label, help, level, fallback, write, savedText, failedText, onClose }: AlertLevelFormProps) {
  const t = useMessages(inventoryMessages);
  const r = useMessages(resourceMessages);
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<number | null>(level);
  const valid = draft === null || (Number.isSafeInteger(draft) && draft >= 0 && draft <= ALERT_LEVEL_MAX);
  const save = useCommand({
    mutationFn: write,
    onSuccess: async () => {
      toast.success(savedText);
      onClose();
      await queryClient.invalidateQueries({ queryKey: queryKeys.inventory.all });
      await queryClient.invalidateQueries({ queryKey: homeLowStockQueryOptions().queryKey });
    },
    onError: () => toast.error(failedText),
  });
  return (
    <form
      method="post"
      noValidate
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid && draft !== level && !save.isPending) save.mutate(draft);
      }}
    >
      <Field id={id} label={label} help={help} error={valid ? undefined : t("alertLevelInvalid")}>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-body">{t("alertWhen")}</span>
          <NumberInput id={id} integer className="w-24" value={draft} placeholder={fallback ? formatNumber(fallback) : undefined} onValueChange={setDraft} />
          <span className="text-body">{t("alertOrFewer")}</span>
        </div>
      </Field>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={onClose}>{r("cancel")}</Button>
        <Button type="submit" disabled={!valid || draft === level} loading={save.isPending}>{r("save")}</Button>
      </div>
    </form>
  );
}

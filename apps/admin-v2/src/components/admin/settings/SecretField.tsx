import type { ReactNode } from "react";
import { SecretInput } from "~/components/admin/shared/SecretInput";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { useMessages } from "~/i18n";
import { secretFieldMessages } from "~/i18n/secret-field";
import { SettingsField } from "./SettingsPage";

/** What stands for a saved key: the API answers it, and reads it back as "unchanged". */
export const SAVED_SECRET = "••••••••••••";

/**
 * A key the store keeps, the same everywhere. A saved one never comes back,
 * only its mask (`saved`; "" when there is none), so the box stays empty with the
 * mask as its placeholder: a click or a tab changes nothing, typing replaces
 * the key, and clearing what was typed keeps the saved one. Removing it is a
 * button of its own. A draft `value` equal to `saved` is unchanged, "" is
 * removed.
 */
export function SecretField({ id, label, value, saved, help, savedHelp, error, optional, plain, removable = true, onChange, ...input }: {
  id: string;
  label: ReactNode;
  value: string;
  saved: string;
  help?: ReactNode;
  /** Instead of "Saved. Type a new value to replace it." */
  savedHelp?: ReactNode;
  error?: ReactNode;
  optional?: boolean;
  /** Shows what is typed: a code that is no password. */
  plain?: boolean;
  /** False where the keys are removed together elsewhere. */
  removable?: boolean;
  disabled?: boolean;
  placeholder?: string;
  maxLength?: number;
  onChange: (value: string) => void;
}) {
  const t = useMessages(secretFieldMessages);
  const kept = saved !== "" && value === saved;
  const removed = saved !== "" && value === "";
  const note = kept ? savedHelp ?? t("saved") : help;
  const Control = plain ? Input : SecretInput;
  return (
    <div className="space-y-1.5">
      <SettingsField id={id} label={label} help={note} error={error} optional={optional}>
        <Control
          {...input}
          id={id}
          value={kept ? "" : value}
          // Never `saved`: just after a save it is the key that was typed.
          placeholder={kept ? SAVED_SECRET : input.placeholder}
          aria-describedby={note ? `${id}-note` : undefined}
          onChange={(event) => onChange(event.target.value || saved)}
        />
      </SettingsField>
      {!saved || !removable || input.disabled ? null : removed ? (
        <p className="flex flex-wrap items-center gap-x-2 text-body text-muted-foreground">
          {t("willRemove")}
          <Button type="button" variant="link" size="sm" onClick={() => onChange(saved)}>{t("keep")}</Button>
        </p>
      ) : (
        <Button type="button" variant="link" size="sm" onClick={() => onChange("")}>{t("remove")}</Button>
      )}
    </div>
  );
}

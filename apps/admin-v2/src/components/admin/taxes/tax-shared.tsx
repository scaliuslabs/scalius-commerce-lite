// Settings → Taxes: what the taxes page and a country's tax page share.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "~/lib/toast";
import { useId } from "react";
import { SettingsCheckbox } from "~/components/admin/settings/SettingsCheckbox";
import { useHasPermission } from "~/contexts/PermissionContext";
import { isAdminApiConflictError } from "~/lib/admin-api-error";
import { SaveConflict } from "~/components/admin/shared/save-errors";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { addressCountriesQueryOptions } from "~/lib/api-query-options/address-rules";
import type { TaxClassRecord } from "~/lib/api-query-options/taxes";
import { countryName } from "~/lib/country-name";
import { queryKeys } from "~/lib/query-keys";
import { useMessages } from "~/i18n";
import { settingsMessages } from "~/i18n/settings";
import { taxesMessages } from "~/i18n/settings-taxes";

export const NONE = "__none__";

export function useCanManageTaxes() {
  return useHasPermission(ADMIN_PERMISSIONS.TAXES_MANAGE);
}

/**
 * Tax writes carry the version they were read at. A stale one is refused:
 * reload the latest and ask the merchant to save again.
 */
export function useWriteFailure() {
  const queryClient = useQueryClient();
  const t = useMessages(taxesMessages);
  const common = useMessages(settingsMessages);
  return async (error: unknown, conflictMessage = t("conflict")) => {
    if (!isAdminApiConflictError(error)) {
      toast.error(common("saveFailed"));
      return;
    }
    await queryClient.invalidateQueries({ queryKey: queryKeys.settings.taxes() });
    toast.error(conflictMessage);
  };
}

/**
 * For save-bar saves: the page banner reports the problem (no toast). A
 * conflict reloads the newer version and keeps the merchant's edits.
 */
export function useSaveFailure(key: readonly unknown[] = queryKeys.settings.taxes()) {
  const queryClient = useQueryClient();
  const t = useMessages(taxesMessages);
  return async (error: unknown): Promise<never> => {
    if (isAdminApiConflictError(error)) {
      await queryClient.invalidateQueries({ queryKey: key });
      throw new SaveConflict(t("conflict"));
    }
    throw error;
  };
}

export function useRefreshTaxes() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: queryKeys.settings.taxes() });
}

/** A yes/no saved with the page or the dialog: a checkbox (DESIGN F9). */
export function CheckRow({
  id,
  label,
  help,
  checked,
  disabled,
  onCheckedChange,
}: {
  id?: string;
  label: string;
  help?: string;
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const ownId = useId();
  return <SettingsCheckbox id={id ?? ownId} label={label} help={help} checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} />;
}

export function useGroupName() {
  const t = useMessages(taxesMessages);
  return (group: TaxClassRecord) => (group.isExempt ? t("taxFreeName", { name: group.name }) : group.name);
}

/** Every country an address can be in, by name in the dashboard language. */
export function useCountryOptions(except: ReadonlySet<string> = new Set()) {
  const codes = useQuery(addressCountriesQueryOptions()).data ?? [];
  return codes
    .filter((code) => !except.has(code))
    .map((code) => ({ value: code, label: countryName(code), keywords: [code] }))
    .sort((left, right) => left.label.localeCompare(right.label));
}

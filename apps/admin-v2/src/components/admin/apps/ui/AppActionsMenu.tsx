// Ready-made "More actions" menus for apps' actions, for pages without a menu
// of their own. Apart from the runner (AppActions) so a page that only runs
// actions from its own menu carries no menu code.
import type { ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { useMessages } from "~/i18n";
import { appActionMessages } from "~/i18n/app-actions";
import { resourceMessages } from "~/i18n/resource";
import { APP_BULK_ACTION_MAX_IDS, appActionKey, useAppActionRunner } from "./AppActions";
import { BulkMenuItem } from "~/components/admin/data-table/BulkMenuItem";
import type { AppTarget } from "./surfaces";

/**
 * A "More actions" menu of apps' actions for one record, after the page's own
 * `extraItems` (menu items); nothing when neither exists.
 */
export function AppActionsMenu({ target, id, size, extraItems }: { target: AppTarget; id: string; size?: "sm"; extraItems?: ReactNode }) {
  const r = useMessages(resourceMessages);
  const runner = useAppActionRunner(target, false);
  if (runner.entries.length === 0 && !extraItems) return null;
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="outline" size={size} loading={runner.pending !== null}>
            {r("moreActions")}
            <ChevronDown aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {extraItems}
          {runner.entries.map((entry) => (
            <DropdownMenuItem
              key={appActionKey(entry)}
              variant={entry.action.destructive ? "destructive" : undefined}
              onSelect={() => runner.start(entry, [id])}
            >
              {entry.action.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {runner.dialogs}
    </>
  );
}

/** Apps' bulk actions for the selected rows (at most 250; null: every match, which no app takes); `onDone` clears the selection after one succeeds. */
export function AppBulkActionsMenu({ target, ids, onDone }: { target: AppTarget; ids: readonly string[] | null; onDone?: () => void }) {
  const t = useMessages(appActionMessages);
  const r = useMessages(resourceMessages);
  const runner = useAppActionRunner(target, true);
  if (runner.entries.length === 0) return null;
  const hint = !ids ? r("tickedRowsOnly") : ids.length > APP_BULK_ACTION_MAX_IDS ? t("tooManySelected", { max: APP_BULK_ACTION_MAX_IDS }) : undefined;
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="outline" size="sm" loading={runner.pending !== null} disabled={ids?.length === 0}>
            {t("appActions")}
            <ChevronDown aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {runner.entries.map((entry) => (
            <BulkMenuItem
              key={appActionKey(entry)}
              label={entry.action.label}
              hint={hint}
              destructive={entry.action.destructive}
              onSelect={() => { if (ids) runner.start(entry, ids, onDone); }}
            />
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {runner.dialogs}
    </>
  );
}

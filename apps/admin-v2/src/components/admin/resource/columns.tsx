import { cn } from "@scalius/shared/utils";
import { DataTableColumnHeader } from "~/components/admin/data-table/DataTableColumnHeader";
import type { Column, TableRowData } from "~/components/admin/data-table/table-config";

/** Sortable column header: `header: sortHeader(t("updated"))`. Its `label` names the column in the column menu. */
export function sortHeader(title: string) {
  function SortHeader<T extends TableRowData>({ column }: { column: Column<T, unknown> }) {
    return <DataTableColumnHeader column={column} title={title} />;
  }
  return Object.assign(SortHeader, { label: title, sortableHeader: true as const });
}

/** Square thumbnail (or icon) in front of a row title; `small` (28px) is the one a 40px row holds. */
export function Thumb({ src, icon: Icon, small }: { src?: string | null; icon: React.ComponentType<{ className?: string }>; small?: boolean }) {
  return (
    <span className={cn("flex shrink-0 items-center justify-center overflow-hidden rounded-md border bg-muted", small ? "size-7" : "size-10")}>
      {src ? <img src={src} alt="" loading="lazy" decoding="async" className="h-full w-full object-cover" /> : <Icon className="h-4 w-4 text-muted-foreground" />}
    </span>
  );
}

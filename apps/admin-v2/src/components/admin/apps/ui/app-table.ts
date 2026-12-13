// Client-side sorting and filtering of an app's table (`sortable` and
// `filterable` columns, packages/shared/src/plugins/ui.ts). Only over the
// rows the document holds (at most 100; a paged table is refused these), by
// each column's declared type, so "10" never sorts before "9" and money of
// one currency sorts by amount.
import type { PluginUiCell, PluginUiColumnType, PluginUiNode, PluginUiTableColumn, PluginUiTableRow } from "@scalius/shared/plugins/ui";

export type TableSort = { key: string; direction: "asc" | "desc" } | null;
/** A filter value of a `badge` or `boolean` column: the badge's words, or "true" / "false". */
export type TableFilters = Readonly<Record<string, string>>;

type Table = Extract<PluginUiNode, { type: "table" }>;

/** The words a cell shows (its search text and a text column's sort key). */
export function cellWords(cell: PluginUiCell | undefined): string {
  if (cell === undefined || cell === null) return "";
  if (typeof cell === "string") return cell;
  if (typeof cell === "number" || typeof cell === "boolean") return String(cell);
  if ("badge" in cell) return cell.badge;
  if ("to" in cell) return cell.text;
  return "";
}

/** A filterable badge or boolean cell's value, or null for an empty cell. */
export function cellFilterValue(cell: PluginUiCell | undefined): string | null {
  if (typeof cell === "boolean") return String(cell);
  if (cell && typeof cell === "object" && "badge" in cell) return cell.badge;
  return null;
}

/** The values a filterable badge or boolean column's rows hold, in first-seen order. */
export function columnFilterValues(table: Table, key: string): string[] {
  const seen = new Set<string>();
  for (const row of table.rows) {
    const value = cellFilterValue(row.cells[key]);
    if (value !== null) seen.add(value);
  }
  return [...seen];
}

/** A newly sorted column's first direction: largest and newest first for numbers, money and dates, A to Z otherwise. */
export function firstDirection(type: PluginUiColumnType | undefined): "asc" | "desc" {
  return type === "number" || type === "money" || type === "date" ? "desc" : "asc";
}

/** The next sort after a header click: its first direction, then the other, then the app's own order. */
export function nextSort(current: TableSort, column: PluginUiTableColumn): TableSort {
  const first = firstDirection(column.type);
  if (!current || current.key !== column.key) return { key: column.key, direction: first };
  return current.direction === first ? { key: column.key, direction: first === "asc" ? "desc" : "asc" } : null;
}

function compareCells(a: PluginUiCell | undefined, b: PluginUiCell | undefined, type: PluginUiColumnType, locale: string): number {
  switch (type) {
    case "number":
      return (a as number) - (b as number);
    case "boolean":
      return Number(a) - Number(b);
    case "money": {
      const left = a as { amountMinor: number; currency: string };
      const right = b as { amountMinor: number; currency: string };
      // Amounts of one currency compare; currencies group by code.
      return left.currency === right.currency ? left.amountMinor - right.amountMinor : left.currency.localeCompare(right.currency);
    }
    case "date":
      return Date.parse((a as { date: string }).date) - Date.parse((b as { date: string }).date);
    case "text":
    case "badge":
      return cellWords(a).localeCompare(cellWords(b), locale, { numeric: true, sensitivity: "base" });
  }
}

const isEmpty = (cell: PluginUiCell | undefined) => cell === undefined || cell === null;

/**
 * The rows to draw: those whose filterable text columns hold every typed
 * word (any case) and whose filtered badge or boolean columns hold the
 * chosen value, sorted by the chosen column (empty cells last either way,
 * ties in the app's order).
 */
export function tableRows(table: Table, view: { sort: TableSort; query: string; filters: TableFilters; locale: string }): PluginUiTableRow[] {
  const words = view.query.trim().toLocaleLowerCase(view.locale).split(/\s+/u).filter(Boolean);
  const textColumns = table.columns.filter((column) => column.filterable && column.type === "text");
  const filtered = table.rows.filter((row) => {
    for (const [key, value] of Object.entries(view.filters)) {
      if (cellFilterValue(row.cells[key]) !== value) return false;
    }
    if (words.length === 0 || textColumns.length === 0) return true;
    const haystack = textColumns.map((column) => cellWords(row.cells[column.key])).join(" ").toLocaleLowerCase(view.locale);
    return words.every((word) => haystack.includes(word));
  });
  const column = view.sort ? table.columns.find((entry) => entry.key === view.sort!.key && entry.sortable && entry.type) : undefined;
  if (!view.sort || !column?.type) return filtered;
  const sign = view.sort.direction === "asc" ? 1 : -1;
  const type = column.type;
  return filtered
    .map((row, index) => ({ row, index }))
    .sort((left, right) => {
      const a = left.row.cells[column.key];
      const b = right.row.cells[column.key];
      if (isEmpty(a) || isEmpty(b)) return isEmpty(a) === isEmpty(b) ? left.index - right.index : isEmpty(a) ? 1 : -1;
      return sign * compareCells(a, b, type, view.locale) || left.index - right.index;
    })
    .map((entry) => entry.row);
}

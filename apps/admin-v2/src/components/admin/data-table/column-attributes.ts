import type { CSSProperties } from "react";
import { PINNED_SELECT_WIDTH } from "~/components/ui/table-pins";
import { ACTIONS_COLUMN, SELECT_COLUMN, isPrimaryColumn, layoutColumnOf } from "./column-layout";
import type { Column, TableRowData } from "./table-config";

/** What a column hands `ui/table.tsx` as custom properties. */
interface ColumnVariables {
  "--pin-min"?: string;
  "--pin-start"?: string;
  "--primary-min"?: string;
  "--column-max"?: string;
}

type ColumnAttributes = {
  className: string;
  "data-numeric"?: "";
  "data-pin"?: "select" | "primary" | "actions";
  "data-after-select"?: "";
  "data-after-numeric"?: "";
  "data-capped"?: "";
  style?: CSSProperties & ColumnVariables;
};

/** Money, counts and quantities: end-aligned with tabular digits (`meta.numeric` or `meta.money`). */
export function isNumericColumn<TData extends TableRowData>(column: Column<TData, unknown> | undefined): boolean {
  const meta = column?.columnDef.meta;
  return Boolean(meta?.numeric || meta?.money);
}

/**
 * Polaris IndexTable spacing: 6px each side of a cell, 12px at the table's
 * edges (the checkbox column keeps its own width).
 */
export const INDEX_CELL = "px-1.5 first:ps-3 last:pe-3";

/** The narrowest a title column gets, unless its list says its titles are shorter (an order's number). */
const PRIMARY_MIN_WIDTH = 160;

/**
 * A column's layout, as data attributes the table cells style themselves by
 * (`components/ui/table.tsx`): numbers right aligned and unwrapped, the
 * columns that pin when the table has to scroll sideways (checkbox and title
 * left, actions right), and a capped width (`meta.maxWidth`, as
 * `--column-max`) that long text truncates at.
 */
export function columnAttributes<TData extends TableRowData>(
  column: Column<TData, unknown>,
  hasSelect: boolean,
  /** The column shown just before this one (T6: 24px after an end-aligned number). */
  previous?: Column<TData, unknown>,
): ColumnAttributes {
  const pin =
    column.id === SELECT_COLUMN ? "select" : column.id === ACTIONS_COLUMN ? "actions" : isPrimaryColumn(column) ? "primary" : undefined;
  const maxWidth = column.columnDef.meta?.maxWidth;
  const style: ColumnVariables = {
    ...pinGeometry(pin, hasSelect),
    ...(pin === "primary" ? { "--primary-min": `${Math.min(layoutColumnOf(column).minWidth, PRIMARY_MIN_WIDTH)}px` } : {}),
    ...(maxWidth ? { "--column-max": `${maxWidth}px` } : {}),
  };
  return {
    className: INDEX_CELL,
    ...(isNumericColumn(column) ? { "data-numeric": "" as const } : {}),
    ...(pin ? { "data-pin": pin } : {}),
    ...(pin === "primary" && hasSelect ? { "data-after-select": "" as const } : {}),
    ...(isNumericColumn(previous) && !isNumericColumn(column) && pin !== "actions" ? { "data-after-numeric": "" as const } : {}),
    ...(maxWidth ? { "data-capped": "" as const } : {}),
    ...(Object.keys(style).length > 0 ? { style } : {}),
  };
}

/**
 * Where the left-pinned columns sit, from one number: the checkbox column is
 * never narrower than `PINNED_SELECT_WIDTH` (an overflowing auto table would
 * shrink it to its 28px content) and the title column sticks exactly that far
 * in, so it never covers the column after it. Applies while the table
 * scrolls sideways, as `--pin-min` and `--pin-start` that `ui/table.tsx` reads.
 */
function pinGeometry(pin: ColumnAttributes["data-pin"], hasSelect: boolean): ColumnVariables {
  if (pin === "select") return { "--pin-min": `${PINNED_SELECT_WIDTH}px` };
  if (pin === "primary") return { "--pin-start": `${hasSelect ? PINNED_SELECT_WIDTH : 0}px` };
  return {};
}

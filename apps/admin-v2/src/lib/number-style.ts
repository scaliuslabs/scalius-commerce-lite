import { numberStyle, type NumberStyle } from "@scalius/shared/number-text";
import { getLocale } from "~/i18n";
import { getStoreRegion } from "~/lib/store-time-zone";

/** What commas and points in a number mean here: as the dashboard writes them, so a shown number reads back as itself. */
export function dashboardNumberStyle(): NumberStyle {
  return numberStyle(getLocale(), getStoreRegion());
}

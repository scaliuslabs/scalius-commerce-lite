import { formatDateTime, formatNumber } from "~/i18n";

/** "4.1", "10" and "GB": a size and its cap in the cap's unit, for a message. */
export function databaseSizeVars({ usedBytes, capBytes }: { usedBytes: number; capBytes: number }) {
  const [unit, bytes] = capBytes >= 1e9 ? ["GB", 1e9] as const : ["MB", 1e6] as const;
  const size = (value: number) => formatNumber(value / bytes, { maximumFractionDigits: unit === "GB" ? 1 : 0 });
  return { used: size(usedBytes), cap: size(capBytes), unit };
}

/** The month a day (YYYY-MM-DD) falls in: a pace is no promise of a day. */
export function roomUntilMonth(day: string): string {
  return formatDateTime(new Date(`${day}T00:00:00Z`), { month: "long", year: "numeric", timeZone: "UTC" });
}

/** A plain object of unknown members: what a parsed body or stored value must be before it is read. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

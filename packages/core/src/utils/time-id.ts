/**
 * `prefix_`, the millisecond it was made in (base 36, fixed width), then
 * `random`: ids sort in the order they were made. Rows are stamped by the
 * second, so a list sorted by time falls back to the id: with a random one two
 * parcels booked in one second change places from store to store, and whatever
 * asks for the latest gets either.
 */
export function timeId(prefix: string, random: string): string {
    return `${prefix}_${Date.now().toString(36).padStart(9, "0")}${random}`;
}

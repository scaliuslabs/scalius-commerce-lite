/**
 * The key a name, code, SKU, option or tag is unique by: SQL's
 * `lower(trim(value))`, as the unique indexes and CHECKs store it. Every
 * provider's `lower()` folds ASCII only (PostgreSQL's columns are COLLATE
 * "C"), so JavaScript's `toLowerCase()` is another key for "Écru" or
 * "Красный": compared with SQL it finds nothing, and stored it fails the CHECK.
 */
export function identityKey(value: string): string {
  return value.trim().replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
}

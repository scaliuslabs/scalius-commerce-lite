// How one app sees another's records (`readAppObjects`): the platform's bridge
// and the test harness ask here, so both hide and refuse the same.
import type { ObjectTypeDeclaration } from "./objects";

export interface AppObjectReader {
  /** The type as this app may query it. */
  declaration: ObjectTypeDeclaration;
  /** Why a query may not filter or sort by these fields, or null. */
  refusal(name: string, query: { where?: unknown; orderBy?: unknown }): string | null;
  /** A record's fields as this app sees them. */
  show(data: Record<string, unknown>): Record<string, unknown>;
}

/**
 * Without the right to buyers' contacts a field marked `contact` reads null,
 * and no index or unique set that holds one is left: a filter would tell
 * whether a number is there, and a page's cursor carries what it is sorted by.
 */
export function appObjectReader<Declaration extends ObjectTypeDeclaration>(declaration: Declaration, contacts: boolean): AppObjectReader & { declaration: Declaration } {
  const hidden = new Set(contacts ? [] : declaration.fields.filter((field) => field.contact).map((field) => field.key));
  if (hidden.size === 0) return { declaration, refusal: () => null, show: (data) => data };
  const open = (sets: Array<string | string[]>) => sets.filter((fields) => ![fields].flat().some((field) => hidden.has(field)));
  return {
    declaration: { ...declaration, indexes: open(declaration.indexes), unique: open(declaration.unique) },
    refusal(name, { where, orderBy }) {
      const asked = [...Object.keys(Object(where)), String((Object(orderBy) as { field?: unknown }).field)].find((field) => hidden.has(field));
      return asked === undefined ? null : `${name}.${asked} is a person's contact: filtering or sorting by it needs the read_customer_emails and read_customer_phones scopes.`;
    },
    show: (data) => Object.fromEntries(Object.entries(data).map(([key, value]) => [key, hidden.has(key) ? null : value])),
  };
}

export const appObjectAbsent = (name: string) =>
  `${name} is not there to read: its app is not installed or keeps the type to itself, or the store owner has not agreed to it yet (the app's page under Apps asks them). Work without it.`;
export const appObjectReadOnly = (name: string) =>
  `${name} is another app's: read it, and never write or check it. To act together, both apps use the store: a tag, a custom field, an order.`;

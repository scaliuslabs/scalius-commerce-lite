// Whether one app may see another's records (`readAppObjects`): the platform's
// bridge, its event drain and the test harness ask here, so all refuse the same.
import type { ObjectTypeDeclaration } from "./objects";
import type { PluginScope } from "./scopes";

/** What opens a type that holds people's contacts: both, since a field's `contact` mark does not say which it is. */
export const APP_OBJECT_CONTACT_SCOPES = ["read_customer_emails", "read_customer_phones"] as const satisfies readonly PluginScope[];

/** A type with a `contact` field. It is read whole or not at all: its app may have put the phone in a record's id or handle too, which nobody can see. */
export const holdsContacts = ({ fields }: Pick<ObjectTypeDeclaration, "fields">): boolean => fields.some((field) => field.contact);

export const appObjectWithheld = (name: string) =>
  `${name} holds people's emails or phone numbers: reading it needs both the ${APP_OBJECT_CONTACT_SCOPES.join(" and ")} scopes, and for a staff member the right to see customers.`;
export const appObjectAbsent = (name: string) =>
  `${name} is not there to read: its app is not installed or keeps the type to itself, or the store owner has not agreed to it yet (the app's page under Apps asks them). Work without it.`;
export const appObjectReadOnly = (name: string) =>
  `${name} is another app's: read it, and never write or check it. To act together, both apps use the store: a tag, a custom field, an order.`;

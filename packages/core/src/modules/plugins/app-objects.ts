// The records of one app that another reads (`readAppObjects`,
// packages/plugin-sdk/docs/apps.md, "Another app's records"). Three things
// must hold at every read and every event, asked from the database each time:
//
//   - the merchant agreed to the type by name (`grant.readAppObjects`);
//   - the type is the one that was there when they agreed: the time it was
//     made stands beside the grant (`agreedAppObjects`), so a name agreed to
//     before the other app came, or a type deleted and made again (its app
//     removed with its data, another developer's app under the same id), is
//     not covered and waits for a yes of its own;
//   - its app is installed and shows the type to staff (`admin` is not "none").
//
// An app that is turned off keeps its records, so they are read.

import type { Database } from "@scalius/database/client";
import { objectTypes, pluginInstallations } from "@scalius/database/schema";
import { APP_OBJECT_CONTACT_SCOPES, holdsContacts } from "@scalius/shared/plugins/app-object-reads";
import { objectTypeId, parseObjectTypeHandle, type ObjectTypeView } from "@scalius/shared/plugins/objects";
import { and, eq, inArray, ne } from "drizzle-orm";
import { presentObjectType } from "../objects";
import type { PluginInstallation } from "./installations";

export interface ReadableAppObject {
  type: ObjectTypeView;
  /** When the type was made (unix seconds): what tells it from another of its name. */
  madeAt: number;
}
/** The types there are to read now, by full name. */
export type ReadableAppObjects = ReadonlyMap<string, ReadableAppObject>;

/** Those of `names` that are another installed app's and shown to staff. Reads nothing for no name. */
export async function readableAppObjects(db: Database, names: Iterable<string>): Promise<ReadableAppObjects> {
  const asked = new Map([...new Set(names)].flatMap((name): Array<[string, string]> => {
    const handle = parseObjectTypeHandle(name);
    return handle ? [[objectTypeId(handle.namespace, handle.type), name]] : [];
  }));
  if (asked.size === 0) return new Map();
  const rows = await db.select({ row: objectTypes }).from(objectTypes)
    .innerJoin(pluginInstallations, eq(pluginInstallations.pluginId, objectTypes.namespace))
    .where(and(inArray(objectTypes.id, [...asked.keys()]), ne(objectTypes.admin, "none"))).all();
  return new Map(rows.map(({ row }) => [asked.get(row.id)!, { type: presentObjectType(row, 0), madeAt: Number(row.createdAt) }]));
}

/** Whether what was agreed to still covers the type of that name. */
export function readsAppObject(agreed: Readonly<Record<string, number>>, name: string, readable: ReadableAppObjects): boolean {
  const made = readable.get(name)?.madeAt;
  return made !== undefined && Object.hasOwn(agreed, name) && agreed[name] === made;
}

/** For each app, the other apps' types it may hear of now: one that holds contacts only with both of their scopes, since a record's id alone may be the phone. One read for all of them, none when nobody asks for any. */
export async function appObjectReaders(db: Database, apps: readonly PluginInstallation[]): Promise<(app: PluginInstallation) => ReadonlySet<string>> {
  const readable = await readableAppObjects(db, apps.flatMap((app) => app.grant?.readAppObjects ?? []));
  return (app) => new Set((app.grant?.readAppObjects ?? []).filter((name) => readsAppObject(app.agreedAppObjects, name, readable)
    && (!holdsContacts(readable.get(name)!.type) || APP_OBJECT_CONTACT_SCOPES.every((scope) => app.grant!.scopes.includes(scope)))));
}

// Which app may hear of which record: who may read it may hear of it. Fan-out
// asks before it writes a delivery, and the delivery asks again under the
// app's live grant (its handlers, its own webhook endpoints and the object
// routes all ask here), so a right taken away also ends what already waits.
import type { EventTopic } from "@scalius/shared/events";
import { OBJECT_MERCHANT_NAMESPACE, OBJECT_TYPE_ID_PREFIX, parseObjectTypeHandle } from "@scalius/shared/plugins/objects";
import { PERMISSIONS } from "../../auth/rbac/permissions";

/** An app as a reader of records: its id and the permissions its live grant confers. */
export interface AppReader {
  pluginId: string;
  permissions: ReadonlySet<string>;
}

/** Whether the app may read records of a type in `namespace`: its own always, the merchant's with `read_objects`, another app's never. */
export function appReadsObjectsOf(app: AppReader, namespace: string): boolean {
  if (namespace === app.pluginId) return true;
  return namespace === OBJECT_MERCHANT_NAMESPACE && app.permissions.has(PERMISSIONS.OBJECTS_VIEW);
}

/**
 * Whether an event's record may be told to `app`, or (null) to an endpoint of
 * the store's own. An object record goes to the apps that may read its type
 * and to the store. A payout is the business of the app that sent it: it goes
 * to that app alone, never to the store's endpoints. Every other record is
 * the store's, and the topics of the grant decide.
 */
export function mayHearOf(app: AppReader | null, event: { topic: EventTopic; facts: unknown }): boolean {
  const facts = (event.facts ?? {}) as { appId?: unknown; objectType?: unknown };
  if (event.topic.startsWith("payout.")) return app !== null && facts.appId === app.pluginId;
  if (app === null || !event.topic.startsWith("object.")) return true;
  const type = typeof facts.objectType === "string" && facts.objectType.startsWith(OBJECT_TYPE_ID_PREFIX)
    ? parseObjectTypeHandle(facts.objectType.slice(OBJECT_TYPE_ID_PREFIX.length))
    : null;
  // A record whose type cannot be told reaches no app.
  return type !== null && appReadsObjectsOf(app, type.namespace);
}

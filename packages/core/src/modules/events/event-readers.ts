// Which app may hear of which record. Fan-out asks before it writes a
// delivery, and the delivery asks again under the app's live grant (its
// handlers, its own webhook endpoints and the object routes all ask here).
import { EVENT_TOPIC_RESOURCE, type EventResourceType, type EventTopic } from "@scalius/shared/events";
import { OBJECT_MERCHANT_NAMESPACE, OBJECT_TYPE_ID_PREFIX, objectTypeHandle, parseObjectTypeHandle } from "@scalius/shared/plugins/objects";
import { PERMISSIONS } from "../../auth/rbac/permissions";

/** An app as a reader of records: its id and the permissions its live grant confers. */
export interface AppReader {
  pluginId: string;
  permissions: ReadonlySet<string>;
  /** Other apps' types its handlers may hear of now, by full name (plugins/app-objects.ts); absent: none. */
  appObjects?: ReadonlySet<string>;
}

/** Whether the object operations and the app's own endpoints reach records in `namespace`: its own always, the merchant's with `read_objects`, another app's never. */
export function appReadsObjectsOf(app: AppReader, namespace: string): boolean {
  if (namespace === app.pluginId) return true;
  return namespace === OBJECT_MERCHANT_NAMESPACE && app.permissions.has(PERMISSIONS.OBJECTS_VIEW);
}

/**
 * Who hears of each kind of record. A new kind does not compile without an answer.
 * - `store`: the store's own endpoints, and every app whose grant holds the topic;
 * - `sender`: the app the record names (`facts.appId`) alone, never the store's endpoints;
 * - `type_readers`: the store's endpoints, and the apps that may read the record's object type. Another
 *   app's records reach a handler alone, which gets an id and reads the record under its own rights; an
 *   app's endpoint would carry the whole record out of the store, so none ever names them (`AppReader.appObjects`).
 */
const HEARD_BY: Readonly<Record<EventResourceType, "store" | "sender" | "type_readers">> = {
  order: "store",
  return: "store",
  product: "store",
  variant: "store",
  customer: "store",
  purchase_order: "store",
  inventory_transfer: "store",
  fulfillment: "store",
  refund: "store",
  shipment: "store",
  payment: "store",
  checkout: "store",
  discount: "store",
  review: "store",
  gift_card: "store",
  gift_card_transaction: "store",
  object: "type_readers",
  conversation: "store",
  payout: "sender",
  warranty: "store",
};

/** Whether an event may be told to `app`, or (null) to an endpoint of the store's own. */
export function mayHearOf(app: AppReader | null, event: { topic: EventTopic; facts: unknown }): boolean {
  const facts = (event.facts ?? {}) as { appId?: unknown; objectType?: unknown };
  switch (HEARD_BY[EVENT_TOPIC_RESOURCE[event.topic]]) {
    case "store":
      return true;
    case "sender":
      return app !== null && facts.appId === app.pluginId;
    case "type_readers": {
      if (app === null) return true;
      const type = typeof facts.objectType === "string" && facts.objectType.startsWith(OBJECT_TYPE_ID_PREFIX)
        ? parseObjectTypeHandle(facts.objectType.slice(OBJECT_TYPE_ID_PREFIX.length))
        : null;
      // A record whose type cannot be told reaches no app.
      return type !== null && (appReadsObjectsOf(app, type.namespace) || app.appObjects?.has(objectTypeHandle(type.namespace, type.type)) === true);
    }
    default:
      return false;
  }
}

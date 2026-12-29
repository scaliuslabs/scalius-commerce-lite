// The sender a request hands committed notification outbox rows to. It is
// small on purpose: routes import it statically, and the delivery code
// (background/notifications.ts) loads only when a row is sent.
import type { NotificationSender } from "@scalius/core/modules/notifications";
import { afterResponse, executionContextOf, type BackgroundCaller } from "./after-response";

/** The send each request has under way: its next one starts after it, so two messages of one order go in turn. */
const underWay = new WeakMap<object, Promise<void>>();

/** Sends the rows after the response (before returning, without an execution context). */
export function notificationSender(caller: BackgroundCaller & { env: Env }): NotificationSender {
  return (outboxIds) => afterResponse(caller, "notification send", async () => {
    const ctx = executionContextOf(caller);
    const send = (underWay.get(ctx) ?? Promise.resolve()).then(async () => {
      const [{ sendNotifications }, { getDb }, { tellingTheDashboard }] = await Promise.all([
        import("./notifications"),
        import("@scalius/database/client"),
        import("./realtime-notices"),
      ]);
      // A chat reply that went, or did not, is news to who still has the thread open.
      await tellingTheDashboard(caller.env, () => sendNotifications(getDb(caller.env), caller.env, ctx, outboxIds));
    });
    underWay.set(ctx, send.catch(() => undefined));
    await send;
  });
}

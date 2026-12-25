import { translate } from "~/i18n";
import { installedAppsMessages } from "~/i18n/apps";
import { topicLabel } from "../settings/webhooks/webhook-format";

/** An event an app asks for, in plain words, with whose records it is told of when not the store's (core events/event-readers.ts). */
export function appEventLabel(topic: string): string {
  const event = topicLabel(topic);
  if (topic.startsWith("object.")) return translate(installedAppsMessages, "eventObjects", { event });
  if (topic.startsWith("payout.")) return translate(installedAppsMessages, "eventPayouts", { event });
  return event;
}

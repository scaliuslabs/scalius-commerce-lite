// Every event fan-out target, in dispatch order: webhooks, then plugin
// subscribers. Composed here because the plugin target
// (`@scalius/core/modules/plugins`) depends on the events module, and what an
// app's endpoint may send is read with the API's operation policies. Each
// target implements `EventFanOutTarget`: idempotent per event id, and one
// indexed read per flush when nobody subscribes to it.
import { webhookFanOutTarget, type EventFanOutTarget } from "@scalius/core/modules/events";
import { pluginEventFanOutTarget } from "@scalius/core/modules/plugins";
import { appWebhookAccessReader } from "../plugins/webhook-access";

export const API_EVENT_FAN_OUT_TARGETS: readonly EventFanOutTarget[] = [webhookFanOutTarget(appWebhookAccessReader), pluginEventFanOutTarget];

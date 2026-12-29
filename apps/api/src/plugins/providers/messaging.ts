// A send through an app's SMS, email, messaging or push provider, as core
// calls it: it answers once the provider took the message and throws a
// `ProviderError` otherwise (@scalius/shared/plugins/providers/messaging).
//
// A failure that may have come after the message went (`uncertain`) is
// repeated only when the app declares `dedupesOnIdempotencyKey` (a send
// repeated under the message's key is applied once) and the message has a
// key; a key alone proves nothing. That is decided here, once, so core reads
// `uncertain` as "never again" for every sender.
//
// The app's words are cut to what may be kept (no phone number, address or
// token) before they reach a receipt or a log; its raw payloads never do.

import { safeProviderText } from "@scalius/core/integrations/provider-text";
import {
  PROVIDER_PORTS,
  ProviderError,
  providerErrorOf,
  type MessageSent,
  type PluginProviderDeclaration,
  type ProviderKind,
} from "@scalius/shared/plugins/providers";

const SEND_PORTS = ["sms", "email", "messaging", "push"] as const satisfies readonly ProviderKind[];
type SendKind = (typeof SEND_PORTS)[number];

export const isSendPort = (kind: ProviderKind): kind is SendKind => (SEND_PORTS as readonly string[]).includes(kind);

export async function sendThroughApp(
  kind: SendKind,
  declaration: PluginProviderDeclaration,
  input: unknown,
  run: () => Promise<unknown>,
  signal?: AbortSignal,
): Promise<MessageSent> {
  // A message that does not fit the port can never pass: refuse it before the app runs.
  if (!PROVIDER_PORTS[kind].send.input.safeParse(input).success) {
    throw new ProviderError("declined", `The message does not fit the ${kind} provider port.`, { code: "message_does_not_fit" });
  }
  // An app that never said it takes photos never gets one, whoever asks.
  if ((input as { photo?: unknown }).photo !== undefined && !("sendsPhotos" in declaration && declaration.sendsPhotos === true)) {
    throw new ProviderError("declined", `${declaration.name} takes no photos.`, { code: "photos_not_supported" });
  }
  try {
    const sent = await run() as MessageSent;
    return sent.rawStatus === undefined ? sent : { ...sent, rawStatus: safeProviderText(sent.rawStatus) ?? "accepted" };
  } catch (error) {
    const failure = providerErrorOf(error)
      // The caller stopped waiting: the app goes on, and may send it.
      ?? (signal?.aborted ? new ProviderError("retryable", `${declaration.name} did not answer in time.`, { uncertain: true, code: "provider_timeout" }) : null);
    if (!failure) throw error;
    const dedupes = "dedupesOnIdempotencyKey" in declaration && declaration.dedupesOnIdempotencyKey === true
      && typeof (input as { idempotencyKey?: unknown }).idempotencyKey === "string";
    throw new ProviderError(failure.category, safeProviderText(failure.message) ?? "The provider gave no reason.", {
      code: failure.code,
      uncertain: failure.uncertain && !dedupes,
    });
  }
}

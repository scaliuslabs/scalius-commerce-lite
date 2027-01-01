// The SMS, email, courier-history, tax, translation, AI, messaging, push, search,
// address, FX and identity ports as core calls them (packages/plugin-sdk/docs/apps.md,
// "Providers"). Every provider a merchant can choose, built in (an adapter in
// this package bound to its saved settings) or an app's
// (`<plugin id>:<provider id>`), is one `BoundProvider` of its port: callers
// send and check through it and never ask which kind they got.
//
// Only the API can run an app (it owns the plugin host), so it hands core an
// `AppProviders` lookup for the request or background run. Core asks it only
// when the saved choice names an app, so a store that uses built-in providers
// reads no plugin table. Without a lookup an app choice fails closed: not
// ready, nothing sent.

import {
  PROVIDER_OPERATIONS,
  ProviderError,
  isQualifiedProviderId,
  providerErrorOf,
  type ProviderCountries,
  type ProviderKind,
  type ProviderPort,
} from "@scalius/shared/plugins/providers";

/** What every provider call gets besides its input. */
export interface ProviderCall {
  /** Aborts the provider call. */
  signal?: AbortSignal;
}

/** One provider of a port, ready to call. */
export type BoundProvider<K extends ProviderKind> = ProviderPort<K, ProviderCall> & {
  /** A built-in id (`resend`, `stripe`) or `<plugin id>:<provider id>`. */
  readonly id: string;
  /** Merchant-facing name. */
  readonly label: string;
  /** The countries it serves (a courier-history checker's buyers); absent means any. */
  readonly countries?: ProviderCountries;
  /** The chat channels a messaging provider carries (`whatsapp`, ...); absent for other ports. */
  readonly channels?: readonly string[];
  /** A messaging provider whose `send` takes a photo beside its text. */
  readonly sendsPhotos?: boolean;
};

/** A built-in call: the adapter's saved settings travel with the call. */
export interface SettingsCall<S> extends ProviderCall {
  settings: S;
}

/** A built-in adapter: one provider's API behind the port, configured per call. */
export type BuiltInAdapter<K extends ProviderKind, S> = ProviderPort<K, SettingsCall<S>> & {
  readonly id: string;
  readonly label: string;
  /** The countries it serves; absent means any. */
  readonly countries?: ProviderCountries;
};

/** The adapter with its settings bound: the port the rest of core calls. */
export function bindProvider<K extends ProviderKind, S>(kind: K, adapter: BuiltInAdapter<K, S>, settings: S): BoundProvider<K> {
  const bound: Record<string, unknown> = { id: adapter.id, label: adapter.label };
  if (adapter.countries !== undefined) bound.countries = adapter.countries;
  const source = adapter as unknown as Record<string, unknown>;
  for (const operation of [...PROVIDER_OPERATIONS[kind].required, ...PROVIDER_OPERATIONS[kind].optional]) {
    const method = source[operation];
    if (typeof method === "function") {
      bound[operation] = (input: unknown, call: ProviderCall = {}) => method.call(adapter, input, { ...call, settings });
    }
  }
  return bound as BoundProvider<K>;
}

/** The ports core reaches through `AppProviders` (payments and couriers have their own registries). */
export type AppProviderKind = Exclude<ProviderKind, "payment" | "courier">;

/**
 * Whether a saved choice names an app provider (`<plugin id>:<provider id>`)
 * rather than a built-in one. Not a type guard: both are strings, so the
 * built-in branch keeps its type.
 */
export function isAppProviderId(id: string): boolean {
  return isQualifiedProviderId(id);
}

/**
 * What the deployment's own email sender (`env.EMAIL`) is called in receipts.
 * It is never a saved choice: no choice means it, so a store that moves
 * elsewhere takes nothing of it along.
 */
export const INCLUDED_SENDER = "included";

/**
 * The code (and reason) of a message no sender took because the key the store
 * saved can no longer be opened (the encryption key changed): the merchant did
 * set the channel up, so its messages wait.
 */
export const SAVED_KEY_UNREADABLE = "saved_key_unreadable";
/** The code of a message for a channel the store never set up, or turned off: nobody was asked, and nothing waits. */
export const SENDER_NOT_SET_UP = "sender_not_set_up";

/** The failure of a message there is no sender for, and whether only its saved key is in the way. */
export function noSender(reason: string, unreadableKey?: boolean): ProviderError {
  return unreadableKey
    ? new ProviderError("misconfigured", SAVED_KEY_UNREADABLE, { code: SAVED_KEY_UNREADABLE })
    : new ProviderError("misconfigured", reason, { code: SENDER_NOT_SET_UP });
}

/**
 * Why a send failed. A sender throws a `ProviderError`; anything else came
 * from the store before a sender was asked (a failed read, a message that
 * could not be written), so nothing went and it is tried again.
 */
export function sendFailureOf(error: unknown): ProviderError {
  return providerErrorOf(error) ?? new ProviderError("retryable", error instanceof Error ? error.message : String(error), { code: "send_not_started" });
}

/** The message may have reached its buyer: it is never sent again. */
export function mayHaveGone(failure: ProviderError): boolean {
  return failure.category === "retryable" && failure.uncertain;
}

/** An app provider a merchant chose: callable, or why it cannot be used now (merchant-facing). */
export type AppProviderChoice<K extends AppProviderKind> =
  | { provider: BoundProvider<K>; issue: null }
  | { provider: null; issue: string; /** Only a saved key that cannot be opened is in the way. */ unreadableKey?: boolean };

/** The app providers one request (or background run) can reach. */
export interface AppProviders {
  /**
   * The app provider `id` names, when the app is installed, active, approved
   * for the port, runnable here and its settings complete and readable.
   */
  resolve<K extends AppProviderKind>(kind: K, id: string): Promise<AppProviderChoice<K>>;
}

/** An app choice through the request's lookup; without one it fails closed. */
export function resolveAppProvider<K extends AppProviderKind>(
  apps: AppProviders | undefined,
  kind: K,
  id: string,
): Promise<AppProviderChoice<K>> {
  if (!apps) return Promise.resolve({ provider: null, issue: "The selected app provider cannot run here." });
  return apps.resolve(kind, id);
}

/** Every state of a hosted payment session (its moves: core's payments `session-lifecycle.ts`; its words: the dashboard's `session.*`). */
export const SESSION_STATUSES = ["processing", "created", "failed", "provider_processing", "cancelling", "paid", "cancelled"] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

/**
 * Why a session did not end in a payment, where the platform itself knows (the
 * dashboard's `session.reason.*`): the buyer left its page or came back
 * refused, a newer try took its place, its provider has not closed it yet, or
 * never did. A provider's own refusal is kept in its words instead.
 */
export const SESSION_REASONS = ["left", "refused", "superseded", "closing", "given_up"] as const;
export type SessionReason = (typeof SESSION_REASONS)[number];

/** A session's stored reason; `detail` is for whoever looks into it, never shown to staff. */
export const sessionReason = (reason: SessionReason, detail?: string): string => (detail ? `${reason}: ${detail}` : reason);

/** The reason a stored text names, or null for a provider's own words. */
export function sessionReasonOf(stored: string): SessionReason | null {
  return SESSION_REASONS.find((reason) => stored === reason || stored.startsWith(`${reason}: `)) ?? null;
}

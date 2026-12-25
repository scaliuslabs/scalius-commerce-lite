/** Every state of a hosted payment session (its moves: core's payments `session-lifecycle.ts`; its words: the dashboard's `session.*`). */
export const SESSION_STATUSES = ["processing", "created", "failed", "provider_processing", "cancelling", "paid", "cancelled"] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

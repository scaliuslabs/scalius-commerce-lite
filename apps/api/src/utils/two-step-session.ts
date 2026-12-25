/**
 * A person's own dashboard session with two-step verification on and passed:
 * the confirmation that giving something else access as them asks for (an
 * agent connection, a device signed in to an app).
 */
export function isTwoStepSession(c: {
  get(key: "user"): { twoFactorEnabled?: boolean };
  get(key: "session"): { twoFactorVerified?: boolean | null } | undefined;
  get(key: "agentPrincipal"): unknown;
}): boolean {
  return !c.get("agentPrincipal") && c.get("user").twoFactorEnabled === true && c.get("session")?.twoFactorVerified === true;
}

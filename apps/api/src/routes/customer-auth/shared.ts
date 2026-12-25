// Helpers and schemas shared by the customer account routes.
import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { getCustomerBySession, getSessionCookie } from "@scalius/core/modules/customers";
import { customerAddressSchema } from "../../schemas/entities";
import { UnauthorizedError } from "../../utils/api-error";
import { getCustomerSessionHashKey } from "../../utils/encryption-key";

export const customerAuthProfileSchema = z.object({
  email: z.string(),
  name: z.string(),
  phone: z.string().nullable().optional(),
  /** The WhatsApp number when it is not the phone (absent: the phone). */
  whatsapp: z.string().nullable().optional(),
  /** The account signs in with this phone (proven by code); changing it takes a code. */
  phoneVerified: z.boolean(),
  customerId: z.string().nullable().optional(),
  /** The address book's default address (checkout prefills it), or null. */
  defaultAddress: customerAddressSchema.nullable(),
  /** A complete default delivery address is saved. Never required. */
  profileComplete: z.boolean(),
});

export async function requireCustomerSession(c: Context<{ Bindings: Env }>) {
  const cookieHeader = c.req.header("Cookie") || null;
  const token = getSessionCookie(cookieHeader);

  if (!token) {
    throw new UnauthorizedError("Authentication required");
  }

  const session = await getCustomerBySession(
    c.get("db"),
    token,
    getCustomerSessionHashKey(c.env as unknown as Record<string, unknown>),
  );

  if (!session) {
    throw new UnauthorizedError("Session expired. Please log in again.");
  }

  return { session, token };
}

/** The signed-in buyer's customer id. */
export async function requireAccountId(c: Context<{ Bindings: Env }>): Promise<string> {
  const { session } = await requireCustomerSession(c);
  if (!session.customerId) throw new UnauthorizedError("Session expired. Please log in again.");
  return session.customerId;
}

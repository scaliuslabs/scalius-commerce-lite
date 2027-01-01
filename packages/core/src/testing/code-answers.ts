// What a code answers whoever does not hold it, on every database: the
// scenarios of code-answers.d1.test.ts (D1, Turso) and its PostgreSQL twin.
import { expect, it, vi } from "vitest";
import type { Database } from "@scalius/database/client";
import { findOrderByReferenceAndContact, sendOrderLookupOtp, verifyOrderLookupOtp } from "../modules/orders";
import { buildCustomerAuthOtpStorageKey, persistCustomerAuthOtpChallenge } from "../modules/customers/customer-auth-otp-challenges";
import { codeWentOut } from "../modules/customers/standing-code";
import { ORDER_LOOKUP_MISS_LIMIT } from "../modules/customers/customer-auth-rate-limit";
import { deriveCustomerAuthOtpDeliveryCode, sendOtp, verifyOtp } from "../modules/customers/customer-auth.service";

export const KEY = btoa("0123456789abcdef0123456789abcdef");
const emailEnv = { EMAIL: { send: vi.fn(async () => ({ messageId: "m" })) } };

/** An account proven by email, one by phone, and an order; every other contact and number is unknown. */
export const CODE_ANSWERS_SEED = [
  `INSERT INTO settings (id, key, value, type, category) VALUES
    ('email', 'document', '{"provider":"","sender":"shop@example.test","resendApiKey":""}', 'json', 'email'),
    ('auth', 'document', '{"email":"optional","whatsapp":"off","channels":["email","sms"]}', 'json', 'customer_auth')`,
  `INSERT INTO customers (id, name, email, phone, origin, account_claimed_at, email_verified_at, phone_verified_at) VALUES
    ('cust_mail', 'Rahima', 'known@example.test', '+8801712000001', 'account', 1700000000, 1700000000, NULL),
    ('cust_phone', 'Karim', NULL, '+8801712000002', 'account', 1700000000, NULL, 1700000000)`,
  `INSERT INTO orders (id, order_number, customer_name, customer_phone, customer_email, shipping_address, city, zone, total_amount_minor, balance_due_minor)
    VALUES ('ORDERKNOWN000001', 1057, 'Buyer', '+8801712000003', 'buyer@example.test', 'House 1', 'c', 'z', 10000, 10000)`,
];

export interface CodeAnswersStore {
  db: Database;
  exec(sql: string): unknown;
}

/** Every kind of contact a visitor may type: an owner's and a stranger's, by email and by phone. */
export const CONTACTS = [
  ["email", "known@example.test"],
  ["email", "stranger@example.test"],
  ["phone", "+8801712000002"],
  ["phone", "+8801712000009"],
] as const;
type Method = (typeof CONTACTS)[number][0];

const otpKeyOf = (method: Method, identifier: string) => buildCustomerAuthOtpStorageKey(method === "email" ? "email" : "sms", identifier, KEY);

/** A code its channel delivered. */
export async function issueCode(db: Database, method: Method, identifier: string): Promise<string> {
  const otpKey = await otpKeyOf(method, identifier);
  const deliveryKey = `dk_${Math.random().toString(36).slice(2)}`;
  const code = await deriveCustomerAuthOtpDeliveryCode({ otpKey, deliveryKey, encryptionKey: KEY });
  const { replaces } = await persistCustomerAuthOtpChallenge(db, {
    otpKey, deliveryKey, method, channel: method === "email" ? "email" : "sms", identifier, deliveryTarget: identifier, code,
    encryptionKey: KEY, contactEncryptionKey: KEY, ttlSeconds: 300, resendCooldownSeconds: 0, maxAttempts: 5,
  });
  await codeWentOut(db, { purpose: "customer_login", challengeKey: otpKey, deliveryKey, channel: method === "email" ? "email" : "sms", replaces });
  return code;
}

export const verify = (db: Database, method: Method, identifier: string, code: string, account?: { name: string; phone?: string }) =>
  verifyOtp(db, { method, identifier, code, account, encryptionKey: KEY, sessionHashKey: "session-key" });

export const send = (db: Database, identifier: string, ip: string) =>
  sendOtp(db, { method: "email", identifier, ip, emailEnv, encryptionKey: KEY, credentialEncryptionKey: KEY });

export const sendOrderCode = (db: Database, reference: string, contact: string, ip: string) =>
  sendOrderLookupOtp(db, { reference, contact, ip, emailEnv, encryptionKey: KEY, credentialEncryptionKey: KEY });

export const findOrder = (db: Database, reference: string, contact: string) =>
  findOrderByReferenceAndContact(db, { reference, contact, encryptionKey: KEY });

/** What a refusal tells: everything of the error that leaves the store. */
export const refusal = (work: Promise<unknown>) => work.then(
  (value) => { throw new Error(`Expected a refusal, got ${JSON.stringify(value)}`); },
  (error: { status?: number; message: string; details?: unknown }) => ({ status: error.status, message: error.message, details: error.details }),
);

const CODE_REFUSED = {
  status: 400,
  message: "That code isn't right or can't be used anymore. Check the latest code we sent, or send a new one.",
  details: { reason: "code_refused" },
};

/** Each way a sign-in code can fail, brought about for one contact; answers the code to try. */
export const DEAD_CODES: Array<[name: string, prepare: (store: CodeAnswersStore, method: Method, identifier: string) => Promise<string>]> = [
  ["never sent", async () => "123456"],
  ["wrong", async ({ db }, method, identifier) => other(await issueCode(db, method, identifier))],
  ["used", async ({ db, exec }, method, identifier) => {
    const code = await issueCode(db, method, identifier);
    await exec("UPDATE customer_auth_otp_challenges SET status = 'consumed', attempts = 1");
    return code;
  }],
  ["locked", async ({ db, exec }, method, identifier) => {
    const code = await issueCode(db, method, identifier);
    await exec("UPDATE customer_auth_otp_challenges SET status = 'locked', attempts = 5");
    return code;
  }],
  ["expired", async ({ db, exec }, method, identifier) => {
    const code = await issueCode(db, method, identifier);
    await exec("UPDATE customer_auth_otp_challenges SET expires_at = 1");
    return code;
  }],
  ["replaced", async ({ db }, method, identifier) => {
    const first = await issueCode(db, method, identifier);
    const second = await issueCode(db, method, identifier);
    return first === second ? other(second) : first;
  }],
];

function other(code: string): string {
  return code === "111111" ? "222222" : "111111";
}

export function codeAnswerScenarios(open: () => Promise<CodeAnswersStore>): void {
  it.each(DEAD_CODES)("answers a code that was %s alike for an account and a stranger, by email and phone", async (_name, prepare) => {
    const store = await open();
    for (const [method, identifier] of CONTACTS) {
      const code = await prepare(store, method, identifier);
      expect(await refusal(verify(store.db, method, identifier, code)), identifier).toEqual(CODE_REFUSED);
      await store.exec("DELETE FROM customer_auth_otp_challenges");
    }
  });

  it("counts a wrong code, locks it at the fifth, and signs in with the right one once", async () => {
    const { db } = await open();
    for (const [method, identifier] of CONTACTS) {
      const code = await issueCode(db, method, identifier);
      for (let attempt = 0; attempt < 4; attempt += 1) await refusal(verify(db, method, identifier, other(code)));
      const account = { name: "New Buyer", phone: "+8801712000008" };
      expect((await verify(db, method, identifier, code, account)).status, identifier).toBe("signed_in");
      expect(await refusal(verify(db, method, identifier, code, account))).toEqual(CODE_REFUSED);

      const locked = await issueCode(db, method, identifier);
      for (let attempt = 0; attempt < 5; attempt += 1) await refusal(verify(db, method, identifier, other(locked)));
      expect(await refusal(verify(db, method, identifier, locked)), identifier).toEqual(CODE_REFUSED);
    }
  });

  it("signs in once when the same code arrives twice at once", async () => {
    const { db } = await open();
    const code = await issueCode(db, "email", "known@example.test");
    const twice = await Promise.allSettled([1, 2].map(() => verify(db, "email", "known@example.test", code)));
    expect(twice.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
  });

  it("answers a wrong order code alike for an order and for a number no order has", async () => {
    const { db } = await open();
    const sent = await sendOrderCode(db, "#1057", "0003", "203.0.113.1");
    const code = await deriveCustomerAuthOtpDeliveryCode({ otpKey: sent.challengeKey!, deliveryKey: sent.deliveryKey!, encryptionKey: KEY });
    const answer = (reference: string, value: string) => refusal(verifyOrderLookupOtp(db, { reference, code: value, encryptionKey: KEY }));
    for (const reference of ["#1057", "#9999"]) expect(await answer(reference, other(code)), reference).toEqual(CODE_REFUSED);
    expect((await verifyOrderLookupOtp(db, { reference: "#1057", code, encryptionKey: KEY })).orderId).toBe("ORDERKNOWN000001");
    expect(await answer("#1057", code)).toEqual(CODE_REFUSED);
  });

  it("takes a day's wrong contacts for one order from everywhere, then opens it by code alone, and only for its own contact", async () => {
    const { db, exec } = await open();
    // Two doors, one count, every spelling of the number.
    for (let miss = 0; miss < ORDER_LOOKUP_MISS_LIMIT.attempts; miss += 1) {
      const guess = String(5000 + miss);
      const answer = await refusal(miss % 2 ? findOrder(db, "1057", guess) : sendOrderCode(db, "#1057", guess, `203.0.113.${miss}`));
      expect(answer.status, guess).toBe(404);
    }
    // Full: a right and a wrong contact are one refusal, which names the way left and its wait.
    const closed = await refusal(findOrder(db, "#1057", "0003"));
    expect(closed).toMatchObject({ details: { reason: "order_lookup_code_only", retryAfterSeconds: expect.any(Number) } });
    expect((closed.details as { retryAfterSeconds: number }).retryAfterSeconds).toBeGreaterThan(23 * 60 * 60);
    expect((await refusal(findOrder(db, "#1057", "9999"))).message).toBe(closed.message);

    // The code stays open for the buyer, and its answer is one for both.
    const right = await sendOrderCode(db, "#1057", "0003", "198.51.100.1");
    const wrong = await sendOrderCode(db, "#1057", "9999", "198.51.100.2");
    const said = ({ afterAnswer: _after, ...answer }: typeof right) => answer;
    expect(said(right)).toEqual(said(wrong));
    expect(said(right)).toMatchObject({ destination: null, channel: null, otpDelivery: null });
    expect(await wrong.afterAnswer!()).toBeNull();
    const delivery = (await right.afterAnswer!())!;
    const code = await deriveCustomerAuthOtpDeliveryCode({ otpKey: delivery.challengeKey, deliveryKey: delivery.deliveryKey, encryptionKey: KEY });
    expect((await verifyOrderLookupOtp(db, { reference: "1057", code, encryptionKey: KEY })).orderId).toBe("ORDERKNOWN000001");

    // Another order is untouched, and the next day the contact opens this one again.
    expect((await refusal(findOrder(db, "#1058", "0003"))).status).toBe(404);
    await exec("UPDATE customer_auth_otp_rate_limits SET window_expires_at = 1");
    expect((await findOrder(db, "#1057", "0003")).id).toBe("ORDERKNOWN000001");
  });

  it("never lets a stranger use up the codes of an order's own contact", async () => {
    const { db } = await open();
    for (let request = 0; request < 15; request += 1) await refusal(sendOrderCode(db, "#1057", "9999", `203.0.113.${request}`));
    expect((await sendOrderCode(db, "#1057", "0003", "198.51.100.1")).otpDelivery).not.toBeNull();
  });
}

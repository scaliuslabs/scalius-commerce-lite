// A random walk over everything that moves, copies, re-types, proves or erases a
// phone number, against a model of two facts: which numbers said no, and which
// contacts each account's owner has given. After every step nobody whose last
// proven word was "no" gets marketing, and no account has an order whose buyer's
// contact its owner did not give. Run on D1
// (opt-outs.d1.test.ts) and on PostgreSQL (opt-outs.postgres-native.test.ts).
import { expect } from "vitest";
import type { Database } from "@scalius/database/client";
import { NO_PHONE } from "@scalius/shared/customer-auth-policy";
import { bulkDeleteCustomers, eraseCustomer, hasOptedOut, linkVerifiedContactOrders, updateCustomer } from "../../customers";
import { importCustomers } from "../../store-transfer/customer-import";
import { unsubscribeWithLink } from "../consent";
import { recordCheckoutMarketingConsent, setCustomerMarketingConsent, subscribeToNewsletter, updateAccountMarketingPreferences } from "../flows";
import { signUnsubscribeToken, verifyUnsubscribeToken } from "../links";
import { marketingSendPermission } from "../messages";

export const OPT_OUT_ENV = { SCALIUS_SECRET: "test-master-secret-that-is-long-enough-123456" };

export interface WalkStore {
    db: Database;
    exec(sql: string): Promise<unknown>;
    rows(sql: string): Promise<Array<Record<string, unknown>>>;
}

const PHONES = Array.from({ length: 8 }, (_, index) => `+880171111111${index}`);
/** A British 01782 345678, once read as the number of somebody in Bangladesh (PHONES[5] and [6]). */
const ADA = "+441782345678";
const SEED = `INSERT INTO customers (id, name, phone, email, origin, account_claimed_at, phone_verified_at, email_verified_at) VALUES
    ('acct_0', 'A', '${PHONES[0]}', 'zero@shop.test', 'account', 1, 1, 1), ('acct_1', 'B', '${PHONES[1]}', 'one@shop.test', 'account', 1, 1, 1),
    ('guest_2', 'C', '${PHONES[2]}', NULL, 'order', NULL, NULL, NULL), ('guest_3', 'D', '${PHONES[3]}', NULL, 'order', NULL, NULL, NULL), ('staff_4', 'E', '${PHONES[4]}', NULL, 'merchant', NULL, NULL, NULL);
    INSERT INTO customers (id, name, phone, origin, phone_unconfirmed) VALUES ('ada', 'Ada', '${PHONES[5]}', 'order', 1);
    INSERT INTO orders (id, customer_id, customer_name, customer_phone, shipping_address, shipping_country_code, shipping_validation_skipped, status, total_amount_minor) VALUES
      ('ada_1', 'ada', 'Ada', '${PHONES[5]}', '1 High Street', 'GB', 1, 'delivered', 100), ('ada_2', NULL, 'Ada', '${PHONES[6]}', '1 High Street', 'GB', 1, 'delivered', 100);
    INSERT INTO order_phone_doubts (order_id) VALUES ('ada_1'), ('ada_2');
    INSERT INTO settings (id, key, value, type, category) VALUES ('s_marketing', 'document', '{"emailDoubleOptIn":false,"checkout":{"enabled":true,"channels":["sms"],"label":{"en":"News","bn":"News"}}}', 'json', 'marketing_consent')`;

/** The same numbers from the same seed (mulberry32). */
function dice(seed: number) {
    let state = seed;
    return (sides: number) => {
        state = (state + 0x6d2b79f5) | 0;
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
        return ((mixed ^ (mixed >>> 14)) >>> 0) % sides;
    };
}

export async function walkOptOuts(store: WalkStore, seed: number, steps: number): Promise<Record<string, number>> {
    const { db } = store;
    const roll = dice(seed);
    const pick = <Item>(items: readonly Item[]) => items[roll(items.length)]!;
    const runtime = { env: OPT_OUT_ENV, ip: "203.0.113.9" };
    const mailed: Array<{ customerId: string; phone: string }> = [];
    const done: Record<string, number> = {};
    await store.exec(SEED);

    // The model: who said no.
    const saidNo = new Set<string>();
    // Whose order it truly is, and what each account's owner has proved.
    const buyers = new Map<string, string[]>([["ada_1", [ADA]], ["ada_2", [ADA]]]);
    const given = new Map<string, Set<string>>([["acct_0", new Set([PHONES[0]!, "zero@shop.test"])], ["acct_1", new Set([PHONES[1]!, "one@shop.test"])]]);
    const says = (phone: unknown, yes: boolean) => void (yes ? saidNo.delete(String(phone)) : saidNo.add(String(phone)));

    for (let step = 0; step < steps; step += 1) {
        const live = await store.rows(`SELECT id, phone, email, account_claimed_at AS claimed FROM customers WHERE deleted_at IS NULL AND phone <> '${NO_PHONE}' ORDER BY phone, id`);
        if (live.length === 0) break;
        const someone = pick(live), phone = pick(PHONES), id = String(someone.id);
        const account = live.filter((row) => row.claimed !== null), guest = live.filter((row) => row.claimed === null);
        const free = PHONES.filter((each) => !live.some((row) => row.phone === each));
        const staff = (state: "subscribed" | "unsubscribed", actor: "staff" | "plugin") =>
            setCustomerMarketingConsent(db, id, { channel: "sms", state, note: "They told us" }, { actor, actorId: "someone" }, runtime);
        const moves: Record<string, () => Promise<unknown>> = {
            form: () => subscribeToNewsletter(db, { channels: ["sms"], phone, language: "en" }, runtime),
            order_box: () => recordCheckoutMarketingConsent(db, { customerId: id, signedInCustomerId: null, order: { phone: String(someone.phone), email: null, whatsapp: null }, language: "en", channels: ["sms"] }, runtime),
            import: () => importCustomers(db, { mode: "upsert", dryRun: false, items: [{ ref: "1", name: "F", phone, email: null, address: null, tags: [], marketing: { email: false, sms: true, whatsapp: false }, consentEvidence: "Old list" }] } as never, { env: OPT_OUT_ENV, actorId: "staff_1" }),
            app: () => staff(pick(["subscribed", "unsubscribed"]), "plugin"),
            staff_no: async () => { await staff("unsubscribed", "staff"); says(someone.phone, false); },
            staff_yes: async () => { await staff("subscribed", "staff"); says(someone.phone, true); },
            link: async () => {
                const mail = mailed.length > 0 ? pick(mailed) : null;
                if (!mail) return;
                await unsubscribeWithLink(db, (await verifyUnsubscribeToken(OPT_OUT_ENV, await signUnsubscribeToken(OPT_OUT_ENV, { customerId: mail.customerId, channel: "sms", contact: mail.phone })))!, { env: OPT_OUT_ENV });
                says(mail.phone, false);
            },
            account_switch: async () => {
                if (account.length === 0) return;
                const own = pick(account), sms = roll(2) === 1;
                await updateAccountMarketingPreferences(db, String(own.id), { sms }, runtime);
                says(own.phone, sms);
            },
            // Staff correct a customer's number, Ada's to her own.
            staff_correct: async () => {
                if (guest.length === 0 || free.length === 0) return;
                const record = pick(guest);
                await updateCustomer(db, String(record.id), { phone: record.id === "ada" ? ADA : pick(free) }, "staff_1");
            },
            // An account proves another number, its own from now on.
            new_number: async () => {
                if (account.length === 0 || free.length === 0) return;
                const own = pick(account), next = pick(free);
                await store.exec(`UPDATE customers SET phone = '${next}', phone_verified_at = 1 WHERE id = '${own.id}'`);
                given.get(String(own.id))!.add(next);
                await linkVerifiedContactOrders(db, String(own.id));
            },
            // Somebody opens an account and proves a number, whoever has used it so far.
            prove: async () => {
                if (account.some((row) => row.phone === phone)) return;
                const opened = `acct_new_${step}`;
                await store.exec(`INSERT INTO customers (id, name, phone, email, origin, account_claimed_at, phone_verified_at, email_verified_at) VALUES ('${opened}', 'New', '${phone}', '${opened}@shop.test', 'account', 1, 1, 1)`);
                given.set(opened, new Set([phone, `${opened}@shop.test`]));
                await linkVerifiedContactOrders(db, opened);
            },
            // Somebody orders with a guest's phone and an account's e-mail: the guest's record joins that account.
            merge: async () => {
                if (account.length === 0 || guest.length === 0) return;
                const from = pick(guest), into = pick(account);
                await store.exec(`INSERT INTO orders (id, customer_id, customer_name, customer_phone, customer_email, requires_shipping, status, total_amount_minor)
                    VALUES ('ord_${seed}_${step}', '${from.id}', 'Buyer', '${from.phone}', '${into.email}', 0, 'delivered', 100)`);
                buyers.set(`ord_${seed}_${step}`, [String(from.phone), String(into.email)]);
                await linkVerifiedContactOrders(db, String(into.id));
            },
            erase: async () => {
                if (roll(3) > 0) return;
                await eraseCustomer(db, { customerId: id, actorId: "staff_1", env: OPT_OUT_ENV });
                expect(await store.rows(`SELECT contact FROM marketing_opt_outs WHERE contact = '${someone.phone}'`)).toEqual([]);
            },
            // For good, which only somebody without an order can be.
            delete: async () => {
                if (roll(3) > 0 || (await store.rows(`SELECT id FROM orders WHERE customer_id = '${id}' OR account_owner_customer_id = '${id}'`)).length > 0) return;
                await bulkDeleteCustomers(db, [id], true, null, OPT_OUT_ENV);
                expect(await store.rows(`SELECT contact FROM marketing_opt_outs WHERE contact = '${someone.phone}'`)).toEqual([]);
            },
        };
        const name = pick(Object.keys(moves));
        await store.exec("DELETE FROM customer_auth_otp_rate_limits");
        await moves[name]!();
        done[name] = (done[name] ?? 0) + 1;

        const at = `seed ${seed}, step ${step}, ${name}`;
        // The list says what the model says, whoever has the number now.
        const listed = await Promise.all(PHONES.map((each) => hasOptedOut(db, OPT_OUT_ENV, "sms", each)));
        expect(PHONES.filter((_, index) => listed[index]), at).toEqual(PHONES.filter((each) => saidNo.has(each)));
        // No record is subscribed at a number that stands on it, and nothing is ever sent to one that said no.
        expect(await store.rows(`SELECT consent.customer_id, consent.contact FROM customer_marketing_consents AS consent
            INNER JOIN marketing_opt_outs AS said_no ON said_no.contact = consent.contact AND said_no.channel = consent.channel WHERE consent.state <> 'unsubscribed'`), at).toEqual([]);
        for (const { id: orderId, owner } of await store.rows("SELECT id, account_owner_customer_id AS owner FROM orders WHERE account_owner_customer_id IS NOT NULL ORDER BY id")) {
            expect(buyers.get(String(orderId))!.some((contact) => given.get(String(owner))!.has(contact)), `${at}: ${orderId} is ${owner}'s`).toBe(true);
        }
        for (const { id: customerId } of await store.rows("SELECT customer_id AS id FROM customer_marketing_consents WHERE state = 'subscribed' ORDER BY contact, customer_id")) {
            const permission = await marketingSendPermission(db, { customerId: String(customerId), channel: "sms" }, { env: OPT_OUT_ENV, storefrontUrl: "https://shop.test" });
            if (!permission.allowed) continue;
            expect(saidNo.has(permission.contact!), at).toBe(false);
            mailed.push({ customerId: String(customerId), phone: permission.contact! });
        }
    }
    return done;
}

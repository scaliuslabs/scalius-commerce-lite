// The surfaces that change marketing consent: the storefront newsletter
// form, the buyer's account, staff (and plugins) in the dashboard, and the
// independent checkout choices (`checkoutConsentChanges`).

import type { Database } from "@scalius/database/client";
import { customerHistory, customerMarketingConsents, customers } from "@scalius/database/schema";
import {
    MARKETING_CHANNELS,
    accountMarketingConsentText,
    marketingConsentContact,
    marketingConsentLabel,
    marketingConsentTextVersion,
    newsletterSubscribeSchema,
    newsletterMarketingConsentText,
    type MARKETING_CONTACT_CHANNELS,
    type MarketingChannel,
    type MarketingConsentSettings,
} from "@scalius/shared/customer-marketing";
import { and, eq, isNull, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { NotFoundError, ValidationError } from "@scalius/core/errors";
import { storedPhone } from "@scalius/shared/customer-auth-policy";
import {
  enforceNewsletterSignupRateLimits,
  findContactCustomer,
  insertCustomer,
  normalizeContactEmail,
} from "../customers";
import type { NotificationSender } from "../notifications";
import { marketingConsentDocument, readTypedPhone } from "../settings";
import {
    applyConsentChanges,
    getCustomerMarketingConsents,
    takeBackCheckoutConsent,
    type ConsentChange,
    type ConsentChangeResult,
    type ConsentText,
    type MarketingConsentView,
} from "./consent";
import type { MarketingLinkEnv } from "./links";

export interface ConsentRuntime {
    env: MarketingLinkEnv;
    send?: NotificationSender;
}

const EMAIL = /^[^\s@<>()",;:]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,63}$/;

export async function readMarketingConsentSettings(db: Database): Promise<MarketingConsentSettings> {
    return marketingConsentDocument.read(db);
}

function normalizeEmail(value: string | undefined): string | null {
    if (!value) return null;
    const email = normalizeContactEmail(value);
    if (!email || !EMAIL.test(email)) throw new ValidationError("Enter a valid email address.", { field: "email" });
    return email;
}

// ── Newsletter ───────────────────────────────────────────────────────────

/**
 * A newsletter signup: each selected channel subscribes the contact typed for
 * it, under that contact's own record (`applySubscriberChanges`); a contact
 * without a selected channel is not kept. E-mail waits for its confirmation
 * link when double opt-in is on. The result depends only on the input and the
 * settings, never on whether the contact was known or opted out before.
 */
export async function subscribeToNewsletter(
    db: Database,
    raw: unknown,
    runtime: ConsentRuntime & { ip: string; rateLimitKey?: string },
): Promise<{ result: "subscribed" | "pending" }> {
    const parsed = newsletterSubscribeSchema.safeParse(raw);
    if (!parsed.success) {
        const channelIssue = parsed.error.issues.some((issue) => issue.path[0] === "channels");
        throw new ValidationError(channelIssue ? "Choose at least one contact channel." : "Enter a valid phone number.", { field: channelIssue ? "channel" : "phone" });
    }
    const input = parsed.data;
    if (!input.phone && input.channels.some((channel) => channel !== "email")) throw new ValidationError("Enter a valid phone number.", { field: "phone" });
    let phone: string | null = null;
    try {
        if (input.phone) phone = await readTypedPhone(db, input.phone);
    } catch (error) {
        const reason = error instanceof ValidationError && (error.details as { reason?: string } | undefined)?.reason === "country_missing" ? "country_missing" : undefined;
        throw new ValidationError(reason ? (error as ValidationError).message : "Enter a valid phone number.", { field: "phone", ...(reason && { reason }) });
    }
    const email = normalizeEmail(input.email);
    await enforceNewsletterSignupRateLimits(db, {
        ip: runtime.ip,
        contacts: [phone, email].filter((contact) => contact !== null),
        hashKey: runtime.rateLimitKey,
    });
    const settings = await readMarketingConsentSettings(db);
    if (input.channels.includes("email") && !email) throw new ValidationError("Add your email address for email offers.", { field: "email" });
    const consentTextValue = newsletterMarketingConsentText(input.language, input.channels);
    const consentText: ConsentText = { text: consentTextValue, version: await marketingConsentTextVersion("newsletter", consentTextValue) };
    const author = { source: "newsletter" as const, actor: "buyer" as const };
    const changes: ConsentChange[] = [
        ...(input.channels.includes("sms") ? [{ ...author, channel: "sms" as const, action: "subscribe" as const, contact: phone!, consentText }] : []),
        ...(input.channels.includes("whatsapp") ? [{ ...author, channel: "whatsapp" as const, action: "subscribe" as const, contact: phone!, consentText }] : []),
        ...(email && input.channels.includes("email") ? [{
            ...author,
            channel: "email" as const,
            action: "subscribe" as const,
            contact: email,
            consentText,
            doubleOptIn: settings.emailDoubleOptIn,
        }] : []),
    ];
    await applySubscriberChanges(db, { phone, email }, changes, runtime);
    return { result: input.channels.includes("email") && email && settings.emailDoubleOptIn ? "pending" : "subscribed" };
}

/**
 * Applies the changes of contacts someone typed without proving them, each
 * under its contact's own record: the phone's for SMS and WhatsApp, the
 * e-mail's for e-mail. A form shows only that someone typed the two together:
 * an e-mail on the phone's record would later receive what the store sends
 * that person.
 */
async function applySubscriberChanges(db: Database, contact: { phone: string | null; email: string | null; name?: string }, changes: readonly ConsentChange[], runtime: ConsentRuntime): Promise<void> {
    const byCustomer = new Map<string, ConsentChange[]>();
    for (const change of changes) {
        const customerId = change.channel === "email" && contact.email
            ? await emailRecord(db, contact.phone, contact.email, contact.name)
            : await contactRecord(db, { phone: contact.phone!, email: null }, contact.name);
        byCustomer.set(customerId, [...(byCustomer.get(customerId) ?? []), change]);
    }
    for (const [customerId, own] of byCustomer) await applyConsentChanges(db, { customerId, changes: own, env: runtime.env, send: runtime.send });
}

/** The phone's record when this already is its e-mail, else the e-mail's own. */
async function emailRecord(db: Database, phone: string | null, email: string, name?: string): Promise<string> {
    const holder = await findContactCustomer(db, { phone, email });
    return holder && normalizeContactEmail(holder.email) === email ? holder.id : contactRecord(db, { phone: null, email }, name);
}

/** The record one contact files under (`findContactCustomer`), creating its guest record when there is none. */
async function contactRecord(db: Database, contact: { phone: string; email: null } | { phone: null; email: string }, name = ""): Promise<string> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
        const owner = await findContactCustomer(db, contact);
        if (owner) return owner.id;
        const id = `cust_${nanoid()}`;
        const known = { name, phone: storedPhone(contact.phone), email: contact.email };
        // One guest record per phone, and per e-mail without a phone: a racing
        // signup or checkout that created it first wins and is re-resolved.
        const inserted = await insertCustomer(db, {
            id,
            ...known,
            origin: "order",
            createdAt: sql`unixepoch()`,
            updatedAt: sql`unixepoch()`,
        }).onConflictDoNothing().returning({ id: customers.id });
        if (inserted.length > 0) {
            await db.insert(customerHistory).values({
                id: `hist_${nanoid()}`,
                customerId: id,
                ...known,
                changeType: "created",
                actor: "buyer",
                createdAt: sql`unixepoch()`,
            });
            return id;
        }
    }
    throw new ValidationError("We could not save your signup. Try again.");
}

// ── An app's form ─────────────────────────────────────────────────────────

/** A consent an app collected (a pop-up, a chat, a till). */
export interface AppConsentResult {
    /** The one the app named; null for a typed contact: whose it is, is not the app's to learn. */
    customerId: string | null;
    channel: MarketingChannel;
    /**
     * Of a customer whose account proved the contact, how the consent now stands (`unsubscribed`: they said no before, and
     * only they can change that). Of any other contact, typed here or on the customer's record, the same for everybody, as
     * the newsletter form answers: `received`, or `pending` when the store confirms by e-mail.
     */
    status: MarketingConsentView["status"] | "received";
}

/**
 * Records that somebody said yes to an app, with the words they saw. The app only says so: it proves nobody, so it
 * follows the rules of the newsletter form. E-mail waits for its confirmation when the store asks for one, an address
 * nobody knows becomes a guest customer of its own, one a named customer never proved is filed as if it had been typed
 * (under whoever it belongs to, not under them), and a "no" of the address or its customer stands
 * (`MAY_UNDO_OPT_OUT` names no app). The same consent again changes nothing.
 */
export async function recordAppMarketingConsent(
    db: Database,
    input: {
        appId: string;
        channel: (typeof MARKETING_CONTACT_CHANNELS)[number];
        /** The sentence beside the box or button, as the person read it. */
        words: string;
        /** Where they saw it: a path of the store, or a place in words. */
        page?: string | null;
    } & ({ customerId: string } | { phone: string; name?: string } | { email: string; name?: string }),
    runtime: ConsentRuntime & { rateLimitKey?: string },
): Promise<AppConsentResult> {
    const { channel } = input;
    const words = input.words.trim();
    if (!words) throw new ValidationError("Send the words the person agreed to.", { field: "words" });
    const settings = await readMarketingConsentSettings(db);
    const version = await marketingConsentTextVersion("app", words);
    const saidYes = (contact: string): ConsentChange => ({
        channel,
        action: "subscribe",
        contact,
        source: "plugin",
        actor: "plugin",
        actorId: input.appId,
        note: input.page?.trim() || null,
        consentText: { text: words, version },
        doubleOptIn: channel === "email" && settings.emailDoubleOptIn,
    });
    /** A named guest's number, for their e-mail: the two stand on one record already (`emailRecord`). An account's vouches for no e-mail it only typed. */
    let guestPhone: string | null = null;
    let typed: { phone: string } | { email: string } | null = "customerId" in input ? null : input;
    if ("customerId" in input) {
        const customer = await db.select({
            id: customers.id, accountClaimedAt: customers.accountClaimedAt, email: customers.email, phone: customers.phone,
            emailVerifiedAt: customers.emailVerifiedAt, phoneVerifiedAt: customers.phoneVerifiedAt,
        }).from(customers).where(and(eq(customers.id, input.customerId), isNull(customers.deletedAt), isNull(customers.erasedAt))).get();
        if (!customer) throw new NotFoundError("Customer not found");
        const contact = marketingConsentContact(channel, customer);
        if (!contact) throw new ValidationError(channel === "email" ? "This customer has no email address." : "This customer has no phone number.", { field: "channel" });
        if (customer.accountClaimedAt && (channel === "email" ? customer.emailVerifiedAt : customer.phoneVerifiedAt)) {
            await applyConsentChanges(db, { customerId: customer.id, changes: [saidYes(contact)], env: runtime.env, send: runtime.send });
            const view = (await getCustomerMarketingConsents(db, customer.id)).find((entry) => entry.channel === channel)!;
            // Nothing written and nothing there: the address stands on the list of those who said no.
            return { customerId: customer.id, channel, status: view.status === "not_subscribed" ? "unsubscribed" : view.status };
        }
        // Nobody proved it: whoever typed it on this record, it may be somebody else's.
        typed = channel === "email" ? { email: contact } : { phone: contact };
        if (!customer.accountClaimedAt) guestPhone = marketingConsentContact("sms", customer);
    }
    const customerId = "customerId" in input ? input.customerId : null;
    const email = typed && "email" in typed ? normalizeEmail(typed.email) : null;
    if ((channel === "email") !== (email !== null)) throw new ValidationError(channel === "email" ? "Send an email address for the email channel." : "Send a phone number for this channel.", { field: "contact" });
    const phone = typed && "phone" in typed ? customerId ? typed.phone : await readTypedPhone(db, typed.phone) : null;
    await enforceNewsletterSignupRateLimits(db, { ip: null, contacts: [(email ?? phone)!], hashKey: runtime.rateLimitKey });
    await applySubscriberChanges(db, { phone: phone ?? guestPhone, email, name: "name" in input ? input.name?.trim() : "" }, [saidYes((email ?? phone)!)], runtime);
    return { customerId, channel, status: email !== null && settings.emailDoubleOptIn ? "pending" : "received" };
}

// ── The buyer's account ───────────────────────────────────────────────────

export interface AccountMarketingChannel {
    channel: MarketingChannel;
    status: MarketingConsentView["status"];
    /** The account has an address for this channel. */
    available: boolean;
}

export async function getAccountMarketingPreferences(db: Database, customerId: string): Promise<{ channels: AccountMarketingChannel[] }> {
    const views = await getCustomerMarketingConsents(db, customerId);
    return { channels: views.map((view) => ({ channel: view.channel, status: view.status, available: view.contact !== null })) };
}

/**
 * The signed-in buyer turns channels on or off. One the account proved changes
 * at once, for the address everywhere. One it only typed may be somebody
 * else's: turning it off stops this account alone, a phone has to be proved
 * before it is turned on, and an e-mail waits for the link sent to it. The
 * answer never depends on what that somebody chose; only their mailbox hears.
 */
export async function updateAccountMarketingPreferences(
    db: Database,
    customerId: string,
    input: Partial<Record<MarketingChannel, boolean>> & { language?: string | null },
    runtime: ConsentRuntime & { ip: string; rateLimitKey?: string },
): Promise<{ channels: AccountMarketingChannel[]; confirmationRequested: boolean }> {
    const customer = await db.select({
        id: customers.id,
        accountClaimedAt: customers.accountClaimedAt,
        email: customers.email,
        phone: customers.phone,
        emailVerifiedAt: customers.emailVerifiedAt,
        phoneVerifiedAt: customers.phoneVerifiedAt,
    }).from(customers).where(and(eq(customers.id, customerId), isNull(customers.deletedAt), sql`${customers.accountClaimedAt} IS NOT NULL`)).get();
    if (!customer) throw new NotFoundError("Account not found");
    // Push is the account itself; the others are an address it has to have proved.
    const provenOn = (channel: MarketingChannel) => channel === "push" || Boolean(channel === "email" ? customer.emailVerifiedAt : customer.phoneVerifiedAt);
    const changes: ConsentChange[] = [];
    for (const channel of MARKETING_CHANNELS) {
        const wanted = input[channel];
        if (wanted === undefined) continue;
        const contact = marketingConsentContact(channel, customer);
        if (wanted && !contact) throw new ValidationError(channel === "push" ? "A customer account is required for marketing push." : channel === "email" ? "Add an email address first." : "Add a phone number first.", { field: channel });
        if (wanted && channel !== "email" && !provenOn(channel)) {
            throw new ValidationError("Verify your phone number first, then turn this on.", { field: channel, reason: "contact_not_verified" });
        }
        const text = accountMarketingConsentText(input.language, channel);
        const consentText: ConsentText | null = wanted
            ? { text, version: await marketingConsentTextVersion("account", text) }
            : null;
        changes.push(wanted && contact
            ? {
                channel,
                action: "subscribe",
                source: "account",
                actor: "buyer",
                contact,
                consentText,
                doubleOptIn: channel === "email" && !customer.emailVerifiedAt,
                contactProven: provenOn(channel),
            }
            : { channel, action: "unsubscribe", source: "account", actor: "buyer", contact: provenOn(channel) ? contact : null });
    }
    // The confirmation goes to a mailbox somebody typed: as often as the newsletter form may write to it.
    const typedEmail = changes.some((change) => change.action === "subscribe" && change.doubleOptIn) ? normalizeContactEmail(customer.email) : null;
    if (typedEmail) await enforceNewsletterSignupRateLimits(db, { ip: runtime.ip, contacts: [typedEmail], hashKey: runtime.rateLimitKey });
    const results = await applyConsentChanges(db, { customerId, changes, env: runtime.env, send: runtime.send });
    return {
        ...await getAccountMarketingPreferences(db, customerId),
        confirmationRequested: results.some((result) => result.confirmationRequested),
    };
}

// ── Staff and plugins ─────────────────────────────────────────────────────

/**
 * Staff (or a plugin through the same operation) record consent the
 * customer gave outside the store, or an opt-out. A subscribe needs a note
 * saying how the customer agreed; it is kept on the audit log.
 */
export async function setCustomerMarketingConsent(
    db: Database,
    customerId: string,
    input: { channel: MarketingChannel; state: "subscribed" | "unsubscribed"; note?: string | null },
    author: { actor: "staff" | "plugin"; actorId: string | null },
    runtime: ConsentRuntime,
): Promise<{ consents: MarketingConsentView[]; result: ConsentChangeResult }> {
    const customer = await db.select({ accountClaimedAt: customers.accountClaimedAt, id: customers.id, email: customers.email, phone: customers.phone, consented: customerMarketingConsents.contact })
        .from(customers)
        .leftJoin(customerMarketingConsents, and(eq(customerMarketingConsents.customerId, customers.id), eq(customerMarketingConsents.channel, input.channel)))
        .where(and(eq(customers.id, customerId), isNull(customers.deletedAt))).get();
    if (!customer) throw new NotFoundError("Customer not found");
    const contact = marketingConsentContact(input.channel, customer);
    if (input.state === "subscribed" && !contact) throw new ValidationError(input.channel === "push" ? "Marketing push requires a customer account." : input.channel === "email" ? "This customer has no email address." : "This customer has no phone number.", { field: "channel" });
    const note = input.note?.trim() || null;
    if (input.state === "subscribed" && author.actor === "staff" && !note) {
        throw new ValidationError("Add a note saying how the customer agreed.", { field: "note" });
    }
    const source = author.actor === "plugin" ? "plugin" as const : "admin" as const;
    const change: ConsentChange = input.state === "subscribed"
        ? { channel: input.channel, action: "subscribe", contact: contact!, source, actor: author.actor, actorId: author.actorId, note }
        // Staff write down what the person said; an app stops the record it names.
        : { channel: input.channel, action: "unsubscribe", source, actor: author.actor, actorId: author.actorId, note, contact: author.actor === "staff" ? contact ?? customer.consented : null };
    const [result] = await applyConsentChanges(db, { customerId, changes: [change], env: runtime.env, send: runtime.send });
    return { consents: await getCustomerMarketingConsents(db, customerId), result: result! };
}

// ── Checkout ──────────────────────────────────────────────────────────────

/**
 * The checkout checkbox, recorded after the order commit (never inside it:
 * consent must not be able to fail an order). Idempotent, best effort: an
 * error is logged without contact details and the order stands.
 */
export async function recordCheckoutMarketingConsent(
    db: Database,
    input: {
        /** The customer the order was filed under. */
        customerId: string;
        /** The signed-in account, when the buyer was signed in. */
        signedInCustomerId: string | null;
        order: { phone: string | null; email: string | null; whatsapp: string | null };
        language: string | null | undefined;
        channels: readonly MarketingChannel[];
        /** The order, while it waits for its payment (`ConsentChange.waitsForOrder`). */
        waitsForOrder?: string;
    },
    runtime: ConsentRuntime,
): Promise<ConsentChangeResult[]> {
    try {
        const settings = await readMarketingConsentSettings(db);
        const account = input.signedInCustomerId
            ? await db.select({
                email: sql<string | null>`CASE WHEN ${customers.emailVerifiedAt} IS NOT NULL THEN ${customers.email} END`,
                phone: sql<string | null>`CASE WHEN ${customers.phoneVerifiedAt} IS NOT NULL THEN ${customers.phone} END`,
            }).from(customers).where(eq(customers.id, input.signedInCustomerId)).get()
            : null;
        const changes = (await checkoutConsentChanges({
            settings,
            language: input.language,
            channels: input.channels,
            order: input.order,
            proven: account ?? null,
        })).map((change) => (change.action === "subscribe" ? { ...change, waitsForOrder: input.waitsForOrder } : change));
        // A signed-in buyer's order may carry somebody else's contact: that one's consent is its own record's, never the
        // account's, whose page would show what the other person chose.
        const typed = account ? changes.filter((change) => change.action === "subscribe" && !change.contactProven) : [];
        if (typed.length > 0) await applySubscriberChanges(db, { phone: input.order.phone, email: normalizeContactEmail(input.order.email) }, typed, runtime);
        const own = changes.filter((change) => !typed.includes(change));
        if (own.length === 0) return [];
        return await applyConsentChanges(db, { customerId: input.customerId, changes: own, env: runtime.env, send: runtime.send });
    } catch (error) {
        console.warn(`[Marketing] Checkout consent not recorded: ${error instanceof Error ? error.name : "error"}`);
        return [];
    }
}

/**
 * The changes the checkout checkbox makes for the order's customer: each
 * configured channel the order has a contact for, only for the address the
 * customer record already has (the order's contact never re-addresses a
 * record). E-mail waits for its confirmation link with double opt-in,
 * unless a signed-in account's verified e-mail is the order's.
 */
export async function checkoutConsentChanges(input: {
    settings: MarketingConsentSettings;
    language: string | null | undefined;
    order: { phone: string | null; email: string | null; whatsapp: string | null };
    /** The contacts the signed-in account has proved, when the buyer is signed in. */
    proven: { email: string | null; phone: string | null } | null;
    channels?: readonly MarketingChannel[];
}): Promise<ConsentChange[]> {
    if (!input.settings.checkout.enabled) return [];
    const label = marketingConsentLabel(input.settings, input.language);

    const email = normalizeContactEmail(input.order.email);
    const changes: ConsentChange[] = [];
    for (const channel of input.settings.checkout.channels) {
        if (!input.channels?.includes(channel)) continue;
        const contact = channel === "email" ? email : channel === "whatsapp" ? (input.order.whatsapp ?? input.order.phone) : input.order.phone;
        if (!contact) continue;
        const contactProven = contact === (channel === "email" ? normalizeContactEmail(input.proven?.email) : input.proven?.phone);
        changes.push({
            channel,
            action: "subscribe",
            source: "checkout",
            actor: "buyer",
            contact,
            consentText: { text: `${label} [${channel}]`, version: await marketingConsentTextVersion("checkout", `${label} [${channel}]`) },
            doubleOptIn: channel === "email" && input.settings.emailDoubleOptIn && !contactProven,
            contactProven,
        });
    }
    return changes;
}

// ── An unsubmitted checkout ───────────────────────────────────────────────

/** The checkout consent box as an autosave carries it: the ticked channels and the page language. */
export interface UnsubmittedCheckoutConsentBox {
    language: "en" | "bn";
    channels: MarketingChannel[];
}

/**
 * The checkout's consent box on a checkout the buyer has not placed (the
 * storefront's autosave), applied when it changes: a newly ticked channel
 * files the typed contact as the newsletter does (that contact's own record,
 * under the signup rate limits) and subscribes it with
 * source `unsubmitted_checkout` and this checkout session, which allows one
 * marketing message, the cart reminder. With double opt-in e-mail stays pending
 * and no link is sent: the order sends it, once it is placed. A newly unticked channel takes back
 * the consent this same checkout gave, and nothing else (a buyer never
 * unsubscribes someone by typing their phone, `takeBackCheckoutConsent`). Best effort: the autosave
 * stands whatever happens here.
 */
export async function applyUnsubmittedCheckoutConsent(
    db: Database,
    input: {
        checkoutSessionId: string;
        phone: string | null;
        email: string | null;
        previous: UnsubmittedCheckoutConsentBox | null;
        current: UnsubmittedCheckoutConsentBox | null;
    },
    runtime: ConsentRuntime & { ip: string; rateLimitKey?: string },
): Promise<{ ticked: MarketingChannel[]; unticked: MarketingChannel[] }> {
    const before = new Set(input.previous?.channels ?? []);
    const after = new Set(input.current?.channels ?? []);
    const ticked = [...after].filter((channel) => !before.has(channel));
    const unticked = [...before].filter((channel) => !after.has(channel));
    if (ticked.length === 0 && unticked.length === 0) return { ticked, unticked };
    try {
        await takeBackCheckoutConsent(db, input.checkoutSessionId, unticked);
        if (ticked.length === 0 || !input.phone) return { ticked, unticked };
        const settings = await readMarketingConsentSettings(db);
        if (!settings.checkout.enabled) return { ticked: [], unticked };
        const phone = await readTypedPhone(db, input.phone);
        const email = normalizeContactEmail(input.email ?? "") || null;
        const contacts = ticked.flatMap((channel) => channel === "email" ? (email ? [email] : []) : [phone]);
        if (contacts.length === 0) return { ticked: [], unticked };
        await enforceNewsletterSignupRateLimits(db, { ip: runtime.ip, contacts, hashKey: runtime.rateLimitKey });
        const changes = (await checkoutConsentChanges({
            settings,
            language: input.current?.language,
            channels: ticked,
            order: { phone, email, whatsapp: null },
            proven: null,
        })).map((change) => change.action === "subscribe"
            ? { ...change, source: "unsubmitted_checkout" as const, checkoutSessionId: input.checkoutSessionId }
            : change);
        await applySubscriberChanges(db, { phone, email }, changes, runtime);
        return { ticked, unticked };
    } catch (error) {
        console.warn(`[Marketing] Unsubmitted checkout consent not recorded: ${error instanceof Error ? error.name : "error"}`);
        return { ticked: [], unticked: [] };
    }
}

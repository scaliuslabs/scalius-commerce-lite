// Signed links in marketing messages. Keys are derived from SCALIUS_SECRET
// with their own HKDF purposes (never the raw master secret, never stored).
//
// Double opt-in: the consent row keeps only SHA-256 of the confirmation token
// and the outbox row only a random nonce; the token is
// HMAC(opt-in key, customerId:nonce), so it exists only in the e-mail the
// notification sender builds. A newer request replaces the row's hash, which voids
// older links; confirming clears it (single use); it expires after 7 days.
//
// Unsubscribe: `u2.<sealed>`, the customer, the channel and the address the link
// was sent to, sealed with AES-GCM: stateless and long-lived (RFC 8058 links
// must keep working), nothing to read or change without the key. It can only
// unsubscribe, and only that address, whatever the customer's is when it is
// clicked. `u1.<customer>.<channel>.<HMAC>` links, mailed before, name no address.
// Rotating SCALIUS_SECRET voids every outstanding link.

import { isMarketSubfolder } from "@scalius/shared/markets";
import { base64UrlToBytes, base64UrlToText, bytesToBase64Url } from "@scalius/shared/base64url";
import { deriveRuntimeSecret, readMasterSecret } from "@scalius/shared/runtime-secrets";
import { isMarketingChannel, type MarketingChannel } from "@scalius/shared/customer-marketing";
import { ServiceUnavailableError } from "@scalius/core/errors";
import { bytesToHex, sha256Hex } from "@scalius/shared/hash";

export const MARKETING_OPT_IN_LINK_PURPOSE = "marketing-opt-in-link";
export const MARKETING_UNSUBSCRIBE_LINK_PURPOSE = "marketing-unsubscribe-link";
const MARKETING_UNSUBSCRIBE_SEAL_PURPOSE = "marketing-unsubscribe-seal";

/** A sealed link of the longest e-mail there is (320 characters) fits. */
export const MARKETING_LINK_TOKEN_MAX = 800;

/** Storefront pages the links open (both reserved top-level paths). */
export const MARKETING_CONFIRM_PATH = "/newsletter/confirm";
export const MARKETING_UNSUBSCRIBE_PATH = "/newsletter/unsubscribe";

export type MarketingLinkEnv = { SCALIUS_SECRET?: unknown };

const encoder = new TextEncoder();

function fromBase64Url(value: string): string | null {
    try {
        return base64UrlToText(value);
    } catch {
        return null;
    }
}

async function secretFor(env: MarketingLinkEnv, purpose: string): Promise<string> {
    const master = readMasterSecret(env as { SCALIUS_SECRET?: string });
    if (!master) throw new ServiceUnavailableError("Marketing links are unavailable right now.");
    return deriveRuntimeSecret(master, purpose);
}

async function sign(env: MarketingLinkEnv, purpose: string, message: string): Promise<string> {
    const key = await crypto.subtle.importKey("raw", encoder.encode(await secretFor(env, purpose)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return bytesToBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message))));
}

function constantTimeEqual(left: string, right: string): boolean {
    if (left.length !== right.length) return false;
    let difference = 0;
    for (let index = 0; index < left.length; index += 1) difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
    return difference === 0;
}

/** A fresh opt-in request nonce (32 hex): stored in the outbox row, useless without the key. */
export function newOptInNonce(): string {
    return bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
}

/** The confirmation token of one opt-in request. */
export async function deriveOptInToken(env: MarketingLinkEnv, input: { customerId: string; nonce: string }): Promise<string> {
    return sign(env, MARKETING_OPT_IN_LINK_PURPOSE, `opt-in:v1:${input.customerId}:${input.nonce}`);
}

/** What the consent row stores for a token (and how a presented token is looked up). */
export async function hashOptInToken(token: string): Promise<string> {
    return sha256Hex(token);
}

async function sealKey(env: MarketingLinkEnv): Promise<CryptoKey> {
    return crypto.subtle.importKey("raw", base64UrlToBytes(await secretFor(env, MARKETING_UNSUBSCRIBE_SEAL_PURPOSE)), "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function signUnsubscribeToken(
    env: MarketingLinkEnv,
    input: { customerId: string; channel: MarketingChannel; contact: string },
): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const words = encoder.encode(`${input.channel}\n${input.customerId}\n${input.contact}`);
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await sealKey(env), words));
    return `u2.${bytesToBase64Url(new Uint8Array([...iv, ...sealed]))}`;
}

/** What a valid unsubscribe link names; `contact` is null on one mailed before links named their address. */
export interface UnsubscribeLink {
    customerId: string;
    channel: MarketingChannel;
    contact: string | null;
}

/** What a valid unsubscribe token names, or null. */
export async function verifyUnsubscribeToken(
    env: MarketingLinkEnv,
    token: unknown,
): Promise<UnsubscribeLink | null> {
    if (typeof token !== "string" || token.length > MARKETING_LINK_TOKEN_MAX) return null;
    const parts = token.split(".");
    if (parts[0] === "u2" && parts.length === 2) return openLink(env, parts[1]!);
    if (parts[0] !== "u1" || parts.length !== 4) return null;
    const [, encodedId, channel, signature] = parts as [string, string, string, string];
    if (!isMarketingChannel(channel) || !/^[A-Za-z0-9_-]{43}$/.test(signature) || !/^[A-Za-z0-9_-]{1,200}$/.test(encodedId)) return null;
    const customerId = fromBase64Url(encodedId);
    if (!customerId || customerId.length > 128) return null;
    const expected = await sign(env, MARKETING_UNSUBSCRIBE_LINK_PURPOSE, `unsubscribe:v1:${customerId}:${channel}`);
    return constantTimeEqual(expected, signature) ? { customerId, channel, contact: null } : null;
}

async function openLink(env: MarketingLinkEnv, sealed: string): Promise<UnsubscribeLink | null> {
    const key = await sealKey(env);
    let words: string;
    try {
        const bytes = base64UrlToBytes(sealed);
        words = new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12) }, key, bytes.slice(12)));
    } catch {
        return null;
    }
    const [channel, customerId, contact] = words.split("\n");
    return isMarketingChannel(channel) && customerId && contact ? { customerId, channel, contact } : null;
}

function storefrontLink(storefrontUrl: string, path: string, token: string): string {
    const url = new URL(path, storefrontUrl);
    url.searchParams.set("token", token);
    return url.toString();
}

/** The page under the buyer's presence (`/bn/...`), so it speaks the message's language. */
function presencePath(presence: string | null | undefined, path: string): string {
    return isMarketSubfolder(presence) ? `/${presence}${path}` : path;
}

/** The confirm page link, or null when the store URL is not an absolute http(s) origin. */
export function marketingConfirmUrl(storefrontUrl: string | null | undefined, token: string, presence?: string | null): string | null {
    return absoluteOrigin(storefrontUrl) ? storefrontLink(storefrontUrl!, presencePath(presence, MARKETING_CONFIRM_PATH), token) : null;
}

export function marketingUnsubscribeUrl(storefrontUrl: string | null | undefined, token: string, presence?: string | null): string | null {
    return absoluteOrigin(storefrontUrl) ? storefrontLink(storefrontUrl!, presencePath(presence, MARKETING_UNSUBSCRIBE_PATH), token) : null;
}

function absoluteOrigin(value: string | null | undefined): boolean {
    if (!value) return false;
    try {
        const url = new URL(value);
        return url.protocol === "https:" || url.protocol === "http:";
    } catch {
        return false;
    }
}

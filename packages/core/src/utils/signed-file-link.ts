// Short-lived signed addresses of one private file each. The key derives from
// SCALIUS_SECRET (HKDF, one label a kind of file), so a secret rotation only
// ends links in flight. A link is a bearer URL: whoever holds it reads the
// file until it ends, so it is never logged or kept, and every failure of it
// is the same 404.
import { bytesToBase64Url } from "@scalius/shared/base64url";
import { deriveRuntimeSecret, readMasterSecret } from "@scalius/shared/runtime-secrets";
import { ServiceUnavailableError } from "../errors";

const encoder = new TextEncoder();
export type SecretEnv = { SCALIUS_SECRET?: unknown };

/** One kind of file: its key's label, the shape of its ids and how long a link lives. */
export interface SignedFileKind {
    purpose: string;
    id: RegExp;
    ttlSeconds: number;
}

/** A key of this store for one purpose. */
export async function storeSecretFor(env: SecretEnv, purpose: string): Promise<string> {
    const master = readMasterSecret(env);
    if (!master) throw new ServiceUnavailableError("Uploads are unavailable right now.");
    return deriveRuntimeSecret(master, purpose);
}

async function sign(env: SecretEnv, kind: SignedFileKind, id: string, expiresAt: number): Promise<string> {
    const key = await crypto.subtle.importKey("raw", encoder.encode(await storeSecretFor(env, kind.purpose)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return bytesToBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(`${id}|${expiresAt}`))));
}

/** The last three segments of the file's address (`<id>/<expiry>/<signature>`), and when it ends (unix seconds). */
export async function signFileLink(env: SecretEnv, kind: SignedFileKind, id: string, now: number = Math.floor(Date.now() / 1000)): Promise<{ path: string; expiresAt: number }> {
    const expiresAt = now + kind.ttlSeconds;
    return { path: `${id}/${expiresAt}/${await sign(env, kind, id, expiresAt)}`, expiresAt };
}

/** Constant-time check of a link: well formed, unexpired and signed by this store. */
export async function verifyFileLink(
    env: SecretEnv,
    kind: SignedFileKind,
    input: { id: string; expiresAt: number; signature: string },
    now: number = Math.floor(Date.now() / 1000),
): Promise<boolean> {
    if (!kind.id.test(input.id) || !/^[A-Za-z0-9_-]{43}$/u.test(input.signature)) return false;
    if (!Number.isSafeInteger(input.expiresAt) || input.expiresAt < now || input.expiresAt > now + kind.ttlSeconds) return false;
    const expected = await sign(env, kind, input.id, input.expiresAt);
    let difference = 0;
    for (let index = 0; index < expected.length; index += 1) {
        difference |= expected.charCodeAt(index) ^ input.signature.charCodeAt(index);
    }
    return difference === 0;
}

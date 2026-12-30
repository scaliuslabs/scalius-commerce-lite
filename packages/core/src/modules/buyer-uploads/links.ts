// Signed links to an attached buyer upload (utils/signed-file-link.ts), and
// the visitor key of the staged cap. A link lives 5 minutes and is handed only
// to staff and the owning app.
import { BUYER_UPLOAD_ID_PATTERN, BUYER_UPLOAD_LINK_PURPOSE, BUYER_UPLOAD_LINK_TTL_SECONDS } from "@scalius/shared/buyer-uploads";
import { hmacSha256Hex } from "@scalius/shared/hash";
import { signFileLink, storeSecretFor, verifyFileLink, type SecretEnv, type SignedFileKind } from "../../utils/signed-file-link";

const VISITOR_PURPOSE = "buyer-upload-visitor";
const BUYER_UPLOAD: SignedFileKind = { purpose: BUYER_UPLOAD_LINK_PURPOSE, id: BUYER_UPLOAD_ID_PATTERN, ttlSeconds: BUYER_UPLOAD_LINK_TTL_SECONDS };

/** The API path of a signed link and when it ends (unix seconds). */
export async function signBuyerUploadLink(env: SecretEnv, uploadId: string, now?: number): Promise<{ path: string; expiresAt: number }> {
    const link = await signFileLink(env, BUYER_UPLOAD, uploadId, now);
    return { ...link, path: `/api/v1/orders/uploads/${link.path}` };
}

/** Constant-time check of a link: well formed, unexpired and signed by this store. */
export async function verifyBuyerUploadLink(env: SecretEnv, input: { uploadId: string; expiresAt: number; signature: string }, now?: number): Promise<boolean> {
    return verifyFileLink(env, BUYER_UPLOAD, { ...input, id: input.uploadId }, now);
}

/** A keyed hash of the staff member who uploads for an app's admin form: their live uploads are capped by it. */
export async function appUploadStaffKey(env: SecretEnv, userId: string): Promise<string> {
    return hmacSha256Hex(await storeSecretFor(env, VISITOR_PURPOSE), `staff:${userId}`);
}

/** A keyed hash of a person at one app's pages: what they may hold there is counted by it. */
export async function pageUploadPersonKey(env: SecretEnv, appId: string, person: { customerId: string | null; orderId: string | null }): Promise<string> {
    return hmacSha256Hex(await storeSecretFor(env, VISITOR_PURPOSE), `page:${appId}:${person.customerId ? `customer:${person.customerId}` : `order:${person.orderId}`}`);
}

/** A keyed hash of the visitor's address: the staged cap counts by it, and the address is never stored. */
export async function buyerUploadVisitorKey(env: SecretEnv, address: string): Promise<string> {
    return hmacSha256Hex(await storeSecretFor(env, VISITOR_PURPOSE), address);
}

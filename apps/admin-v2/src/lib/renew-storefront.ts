import type { QueryClient } from "@tanstack/react-query";
import { withStorefrontSeenSeq } from "@scalius/shared/storefront-cache-path";
import { storefrontUrlQueryOptions } from "~/lib/api-query-options/storefront-url";
import { readStoreCommitSeq } from "~/lib/store-commit-seq";

/** How long a publish waits for the shop at most: it is live either way. */
export const RENEW_STOREFRONT_WAIT_MS = 1_500;

/**
 * One quiet visit to the shop after a publish, from the merchant's own browser
 * and carrying the publish's change clock (`_sv`): it brings the data center he
 * looks from up to date, so whichever page of his shop he opens or reloads
 * next shows what he published, in any tab. Without it that page may be up to
 * 15 seconds old. Never fails and never holds the publish up for long.
 */
export async function renewStorefront(queryClient: QueryClient): Promise<void> {
  try {
    const { storefrontUrl } = (await queryClient.ensureQueryData(storefrontUrlQueryOptions())) as { storefrontUrl?: string | null };
    if (!storefrontUrl) return;
    const home = withStorefrontSeenSeq(`${storefrontUrl.replace(/\/$/, "")}/`, readStoreCommitSeq());
    await fetch(home, { mode: "no-cors", cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(RENEW_STOREFRONT_WAIT_MS) });
  } catch {
    // The shop is live either way: it renews itself within 15 seconds.
  }
}

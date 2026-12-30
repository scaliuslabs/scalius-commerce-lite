import { queryOptions } from "@tanstack/react-query";
import { postApiV1AdminResourcesOrdersByIdEditsQuote } from "@scalius/api-client/sdk";
import { apiData } from "~/lib/api";
import type { EditBody } from "./edit-draft";

/**
 * What an edit of the order at `revision` comes to; an empty one answers what
 * may change. Its key holds the revision and stands apart from the order's own
 * (`invalidateOrder`): the order read again at a newer revision asks anew, and
 * the old one is never asked about a revision that is gone.
 */
export const editQuoteOptions = (orderId: string, revision: number, body: EditBody) => queryOptions({
  queryKey: ["orders", "edit-quote", { orderId, revision, body }] as const,
  queryFn: () => apiData(postApiV1AdminResourcesOrdersByIdEditsQuote({ path: { id: orderId }, body: { ...body, expectedRevision: revision } })),
  // A price or the stock may have moved since: a look back at an earlier choice asks again.
  staleTime: 5_000,
  gcTime: 60_000,
  retry: false,
});

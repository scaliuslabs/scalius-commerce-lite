import { useQueryClient } from "@tanstack/react-query";
import { postApiV1AdminResourcesOrdersBulkTag } from "@scalius/api-client/sdk";
import { TagsCard } from "~/components/admin/customers/TagsCard";
import { apiData } from "~/lib/api";
import { orderQueryOptions } from "~/lib/api-query-options/orders";

/** The order's tags, as a customer's are. */
export function OrderTagsCard({ orderId, tags, canEdit }: { orderId: string; tags: readonly string[]; canEdit: boolean }) {
  const queryClient = useQueryClient();
  return (
    <TagsCard
      id="order-tags"
      tags={tags}
      canEdit={canEdit}
      suggest={false}
      change={(change) => apiData(postApiV1AdminResourcesOrdersBulkTag({ body: { orderIds: [orderId], ...change } }))}
      reread={async () => (await queryClient.fetchQuery({ ...orderQueryOptions(orderId), staleTime: 0 })).tags ?? []}
    />
  );
}

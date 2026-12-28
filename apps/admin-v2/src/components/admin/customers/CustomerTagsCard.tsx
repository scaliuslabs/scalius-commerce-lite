import { useQueryClient } from "@tanstack/react-query";
import { bulkUpdateCustomerTags } from "~/lib/api-mutations/customers";
import { customerQueryOptions } from "~/lib/api-query-options/customers";
import { queryKeys } from "~/lib/query-keys";
import { TagsCard } from "./TagsCard";

/** The customer page's Tags card. */
export function CustomerTagsCard({ customerId, tags, canEdit }: { customerId: string; tags: readonly string[]; canEdit: boolean }) {
  const queryClient = useQueryClient();
  return (
    <TagsCard
      id="customer-tags"
      tags={tags}
      canEdit={canEdit}
      change={(change) => bulkUpdateCustomerTags({ customerIds: [customerId], ...change })}
      reread={async () => {
        void queryClient.invalidateQueries({ queryKey: queryKeys.customers.list() });
        void queryClient.invalidateQueries({ queryKey: queryKeys.customers.tags() });
        void queryClient.invalidateQueries({ queryKey: queryKeys.customers.marketing(customerId) });
        return (await queryClient.fetchQuery({ ...customerQueryOptions(customerId), staleTime: 0 })).tags;
      }}
    />
  );
}

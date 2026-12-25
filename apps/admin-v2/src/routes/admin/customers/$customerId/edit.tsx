import { createFileRoute } from "@tanstack/react-router";
import { useSuspenseQuery } from "@tanstack/react-query";
import { CustomerForm } from "~/components/admin/CustomerForm";
import { customerQueryOptions } from "~/lib/api-query-options/customers";
import { RouteErrorComponent } from "~/lib/route-error";
import { pageHead } from "~/i18n/page-titles";
import { loadEditorRecord } from "~/lib/route-query-warming";

export const Route = createFileRoute("/admin/customers/$customerId/edit")({
  loader: ({ context: { queryClient }, params }) =>
    loadEditorRecord(queryClient, customerQueryOptions(params.customerId)),
  head: () => pageHead("customer"),
  errorComponent: RouteErrorComponent,
  component: CustomerPage,
});

function CustomerPage() {
  const { customerId } = Route.useParams();
  const { data } = useSuspenseQuery(customerQueryOptions(customerId));
  return (
    <CustomerForm
      isEdit
      record={data}
      defaultValues={{
        id: data.id,
        name: data.name,
        email: data.email,
        phone: data.phone ?? "",
      }}
    />
  );
}

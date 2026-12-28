import { useMemo } from "react";
import { orderAddressDraft } from "~/components/admin/address/address-draft";
import { createFileRoute, Link } from "@tanstack/react-router";
import { formatOrderNumber } from "~/lib/order-number";
import { OrderForm } from "~/components/admin/OrderForm";
import { PageHeader } from "~/components/admin/resource/PageHeader";
import { Button } from "~/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "~/components/ui/card";
import { orderFormDataQueryOptions, orderQueryOptions } from "~/lib/api-query-options/orders";
import { useMessages } from "~/i18n";
import { orderEditLockMessages } from "~/i18n/order-edit-locks";
import { orderFormMessages } from "~/i18n/order-form";
import { OrderFormRouteError } from "../-OrderFormRouteError";
import { orderEditState, savedDeliveryMethod } from "../-order-form-route-state";
import { formItems, formProducts } from "~/components/admin/order-form/order-form-data";
import { pageHead } from "~/i18n/page-titles";
import { loadEditorRecord } from "~/lib/route-query-warming";

export const Route = createFileRoute("/admin/orders/$orderId/edit")({
  loader: async ({ context: { queryClient }, params }) => {
    const [data, order] = await Promise.all([
      // Always fresh: the saved version and the edit rules must match the server.
      queryClient.fetchQuery({ ...orderFormDataQueryOptions(params.orderId), staleTime: 0 }),
      // The cash still to collect, for the review's "before → after" line, and the delivery method.
      loadEditorRecord(queryClient, orderQueryOptions(params.orderId)),
    ]);
    const { shippingMethodId, shippingMethodKind, savedShippingMethod } = savedDeliveryMethod(order);
    return {
      ...data,
      defaultValues: { ...data.defaultValues, shippingMethodId, shippingMethodKind },
      savedShippingMethod,
      cashToCollect: order.balanceDue,
      // The order's own currency (a market's, for a market order): the form types, shows and sends its amounts in it.
      currencyCode: order.currencyCode,
    };
  },
  head: ({ loaderData, params }) => pageHead("editOrder", {
    number: formatOrderNumber(loaderData?.order.orderNumber, params.orderId),
  }),
  errorComponent: OrderFormRouteError,
  component: EditOrderPage,
});

function EditOrderPage() {
  const { orderId } = Route.useParams();
  const data = Route.useLoaderData();
  const t = useMessages(orderFormMessages);
  const locks = useMessages(orderEditLockMessages);
  const orderLabel = formatOrderNumber(data.order.orderNumber, orderId);
  const edit = orderEditState(data.editReadiness);
  // Saved lines with what each SKU is and its frozen buyer inputs; products with the inputs they ask.
  const form = useMemo(() => {
    const products = formProducts(data.productsWithVariants);
    const saved = data.defaultValues;
    return {
      products,
      defaultValues: {
        ...saved,
        // An order placed without a phone: staff add one to amend it (a cash order needs it).
        customerPhone: saved.customerPhone ?? "",
        shippingCountryCode: orderAddressDraft(saved).countryCode,
        shippingAddress: saved.shippingAddress ?? "",
        shippingAddressLine2: saved.shippingAddressLine2 ?? "",
        shippingDependentLocality: saved.shippingDependentLocality ?? "",
        shippingLocality: saved.shippingLocality ?? "",
        shippingAdminArea: saved.shippingAdminArea ?? "",
        shippingPostalCode: saved.shippingPostalCode ?? "",
        shippingCompany: saved.shippingCompany ?? "",
        // An address saved without its country's check stays so unless staff untick it.
        skipAddressValidation: saved.shippingValidationSkipped ?? false,
        city: saved.city ?? "",
        zone: saved.zone ?? "",
        items: formItems(saved.items, products),
      },
    };
  }, [data.defaultValues, data.productsWithVariants]);

  if (edit.mode === "amend") {
    return (
      <OrderForm
        mode="amend"
        products={form.products}
        defaultValues={form.defaultValues}
        orderLabel={orderLabel}
        cashToCollect={data.cashToCollect}
        currencyCode={data.currencyCode}
        savedShippingMethod={data.savedShippingMethod}
        amendShipsNothing={!data.defaultValues.shippingMethodKind && data.defaultValues.requiresShipping === false}
      />
    );
  }

  return (
    <>
      <PageHeader title={t("editOrder", { number: orderLabel })} backTo={`/admin/orders/${orderId}`} />
      <Card>
        <CardHeader>
          <CardTitle>{t("lockedTitle")}</CardTitle>
          <CardDescription>{locks(edit.message)}</CardDescription>
          {edit.canEditDetails ? <CardDescription>{t("detailsStillEditable")}</CardDescription> : null}
        </CardHeader>
        <CardContent>
          <Button asChild>
            <Link to="/admin/orders/$orderId" params={{ orderId }}>
              {t("backToOrder")}
            </Link>
          </Button>
        </CardContent>
      </Card>
    </>
  );
}

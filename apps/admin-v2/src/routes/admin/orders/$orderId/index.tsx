import { createFileRoute } from "@tanstack/react-router";
import { pollWhileOffline } from "~/lib/admin-query-client";
import { useMemo } from "react";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { formatOrderNumber } from "~/lib/order-number";
import { OrderView } from "~/components/admin/OrderView";
import type { DeliveryProviderRecord } from "~/lib/api-query-options/delivery";
import type { Order, OrderShipment, OrderTimestamp } from "~/components/admin/orderview/types";
import {
  orderQueryOptions,
  orderShipmentsQueryOptions,
  type OrderDetailDto,
  type OrderShipmentDto,
} from "~/lib/api-query-options/orders";
import { deliveryProvidersQueryOptions } from "~/lib/api-query-options/delivery";
import {
  ORDER_DETAIL_PREFETCH_STALE_MS,
  prefetchOrderDetailQueries,
} from "~/lib/order-detail-prefetch";
import { getOrderActionPermissions } from "~/lib/order-action-permissions";
import { useOrderActionPermissions } from "~/hooks/use-order-action-permissions";
import {
  resolveOrderOperationalReadState,
  type OrderOperationalReadState,
} from "~/lib/order-operational-read-state";
import { titleHead } from "~/i18n/page-titles";

function toOrderShipment(shipment: OrderShipmentDto, fallbackTimestamp: OrderTimestamp): OrderShipment {
  const raw = shipment as Record<string, unknown>;
  const createdAt = typeof raw.createdAt === "string" || typeof raw.createdAt === "number"
    ? raw.createdAt
    : fallbackTimestamp;
  const updatedAt = typeof raw.updatedAt === "string" || typeof raw.updatedAt === "number"
    ? raw.updatedAt
    : createdAt;
  const metadata = raw.metadata;
  return {
    id: shipment.id,
    orderId: shipment.orderId,
    providerId: shipment.providerId,
    providerType: shipment.providerType,
    providerName: shipment.providerName,
    externalId: shipment.externalId,
    trackingId: shipment.trackingId,
    trackingUrl: typeof raw.trackingUrl === "string" ? raw.trackingUrl : null,
    courierName: typeof raw.courierName === "string" ? raw.courierName : null,
    status: shipment.status,
    rawStatus: shipment.rawStatus,
    note: typeof raw.note === "string" ? raw.note : null,
    metadata: typeof metadata === "string" || (metadata && typeof metadata === "object" && !Array.isArray(metadata))
      ? metadata as OrderShipment["metadata"]
      : null,
    shipmentAmount: typeof raw.shipmentAmount === "number" ? raw.shipmentAmount : null,
    isFinalShipment: typeof raw.isFinalShipment === "boolean" ? raw.isFinalShipment : null,
    pickedUpAt: shipment.pickedUpAt,
    returningAt: shipment.returningAt,
    createdAt,
    updatedAt,
    lastChecked: shipment.lastChecked ?? updatedAt,
  };
}

function toOrderViewModel(
  order: OrderDetailDto,
  shipments: OrderShipmentDto[],
  deliveryProviders: DeliveryProviderRecord[],
  operationalReads: Order["operationalReads"],
): Order {
  return {
    ...order,
    shippingAddress: order.shippingAddress ?? "",
    city: order.city ?? "",
    zone: order.zone ?? "",
    cityName: order.cityName ?? undefined,
    zoneName: order.zoneName ?? undefined,
    supportRequests: order.supportRequests ?? [],
    appRiskChecks: order.appRiskChecks ?? [],
    holds: (order.holds ?? []).map((hold) => ({
      ...hold,
      releasedAt: typeof hold.releasedAt === "string" || typeof hold.releasedAt === "number" ? hold.releasedAt : null,
    })),
    shipments: shipments.map((shipment) => toOrderShipment(shipment, order.createdAt)),
    deliveryProviders,
    operationalReads,
  };
}

function readState(query: { isLoading: boolean; isError: boolean; isFetching: boolean; data: unknown }): OrderOperationalReadState {
  return resolveOrderOperationalReadState({
    loading: query.isLoading,
    error: query.isError,
    fetching: query.isFetching,
    hasData: query.data !== undefined,
  });
}

export const Route = createFileRoute("/admin/orders/$orderId/")({
  loader: async ({ context, params }) => {
    const { canManageOrderShipments } = getOrderActionPermissions(
      (permission) => context.isSuperAdmin || context.permissions.includes(permission),
    );
    const order = await prefetchOrderDetailQueries(context.queryClient, params.orderId, {
      couriers: canManageOrderShipments,
    });
    return { name: formatOrderNumber(order.orderNumber, order.id) };
  },
  head: ({ loaderData }) => titleHead(loaderData?.name ?? ""),
  component: OrderViewPage,
});

function OrderViewPage() {
  const { orderId } = Route.useParams();
  const { canManageOrderShipments } = useOrderActionPermissions();
  // Webhook-driven updates (shipment status, payment confirmation) arrive
  // through the realtime hub; the poll runs only while it is unreachable.
  const { data: order } = useSuspenseQuery({
    ...orderQueryOptions(orderId),
    staleTime: ORDER_DETAIL_PREFETCH_STALE_MS,
    refetchInterval: pollWhileOffline(30_000),
  });
  const shipmentsQuery = useQuery({
    ...orderShipmentsQueryOptions(orderId),
    staleTime: ORDER_DETAIL_PREFETCH_STALE_MS,
    refetchInterval: pollWhileOffline(30_000),
  });
  // The courier list is only readable by staff who can book couriers.
  const providersQuery = useQuery({
    ...deliveryProvidersQueryOptions(),
    enabled: canManageOrderShipments,
    staleTime: ORDER_DETAIL_PREFETCH_STALE_MS,
  });

  const { data: shipments, isLoading: shipmentsLoading, isError: shipmentsError, isFetching: shipmentsFetching } = shipmentsQuery;
  const { data: providers, isLoading: providersLoading, isError: providersError, isFetching: providersFetching } = providersQuery;
  const fullOrder = useMemo(() => toOrderViewModel(
    order,
    Array.isArray(shipments) ? shipments : [],
    Array.isArray(providers)
      ? (providers as DeliveryProviderRecord[]).filter((provider) => provider.isActive)
      : [],
    {
      shipments: readState({ data: shipments, isLoading: shipmentsLoading, isError: shipmentsError, isFetching: shipmentsFetching }),
      deliveryProviders: readState({ data: providers, isLoading: providersLoading, isError: providersError, isFetching: providersFetching }),
    },
  ), [
    order,
    shipments, shipmentsLoading, shipmentsError, shipmentsFetching,
    providers, providersLoading, providersError, providersFetching,
  ]);

  return <OrderView order={fullOrder} />;
}


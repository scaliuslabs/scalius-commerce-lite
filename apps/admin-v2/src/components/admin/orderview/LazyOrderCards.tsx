import { Suspense, type ComponentProps } from "react";
import type { OrderAttributesCard as OrderAttributesCardType } from "./OrderAttributesCard";
import type { OrderNotificationsCard as OrderNotificationsCardType } from "./OrderNotificationsCard";
import type { OrderReturnsCard as OrderReturnsCardType } from "./OrderReturnsCard";
import type { OrderTagsCard as OrderTagsCardType } from "./OrderTagsCard";
import type { OrderTimelineCard as OrderTimelineCardType } from "./OrderTimelineCard";
import { lazy } from "~/lib/lazy";

// Cards below everything an order needs first: their code and words load after the page.
const OrderNotificationsCard = lazy(() => import("./OrderNotificationsCard").then((module) => ({ default: module.OrderNotificationsCard })));
const OrderReturnsCard = lazy(() => import("./OrderReturnsCard").then((module) => ({ default: module.OrderReturnsCard })));
const OrderTimelineCard = lazy(() => import("./OrderTimelineCard").then((module) => ({ default: module.OrderTimelineCard })));
// Apps' checkout answers: most orders carry none, so their words (the apps'
// translations, the answer formats) load only for an order that has some.
const OrderAttributesCard = lazy(() => import("./OrderAttributesCard").then((module) => ({ default: module.OrderAttributesCard })));
const OrderTagsCard = lazy(() => import("./OrderTagsCard").then((module) => ({ default: module.OrderTagsCard })));

export function LazyOrderNotificationsCard(props: ComponentProps<typeof OrderNotificationsCardType>) {
  return (
    <Suspense fallback={null}>
      <OrderNotificationsCard {...props} />
    </Suspense>
  );
}

export function LazyOrderReturnsCard(props: ComponentProps<typeof OrderReturnsCardType>) {
  return (
    <Suspense fallback={null}>
      <OrderReturnsCard {...props} />
    </Suspense>
  );
}

export function LazyOrderTimelineCard(props: ComponentProps<typeof OrderTimelineCardType>) {
  return (
    <Suspense fallback={null}>
      <OrderTimelineCard {...props} />
    </Suspense>
  );
}

export function LazyOrderAttributesCard(props: ComponentProps<typeof OrderAttributesCardType>) {
  if (Object.keys(props.attributes ?? {}).length === 0) return null;
  return (
    <Suspense fallback={null}>
      <OrderAttributesCard {...props} />
    </Suspense>
  );
}

export function LazyOrderTagsCard(props: ComponentProps<typeof OrderTagsCardType>) {
  if (!props.canEdit && props.tags.length === 0) return null;
  return (
    <Suspense fallback={null}>
      <OrderTagsCard {...props} />
    </Suspense>
  );
}

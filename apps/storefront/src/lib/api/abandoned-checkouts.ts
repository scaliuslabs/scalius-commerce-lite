// src/lib/api/abandoned-checkouts.ts

import type { PostApiV1AbandonedCheckoutsData } from "@scalius/api-client/types";

type AbandonedCheckoutBody = NonNullable<PostApiV1AbandonedCheckoutsData["body"]>;

export interface AbandonedCheckoutPayload {
  checkoutId: string;
  customerPhone?: string;
  checkoutData: AbandonedCheckoutBody["checkoutData"];
}

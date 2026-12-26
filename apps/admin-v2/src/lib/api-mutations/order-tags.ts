import { putApiV1AdminResourcesOrdersByIdTags } from "@scalius/api-client/sdk";
import { apiData } from "../api";

/** Replaces an order's tags; resolves with them as stored. */
export const saveOrderTags = async (id: string, tags: string[]) =>
  (await apiData(putApiV1AdminResourcesOrdersByIdTags({ path: { id }, body: { tags } }))).order.tags;

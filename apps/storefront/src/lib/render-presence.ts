import { isMarketSubfolder } from "@scalius/shared/markets";

/** The presence of a render request. Only the gateway sets it; an inbound copy is dropped (market-presence.ts). */
export const PRESENCE_HEADER = "X-Scalius-Presence";

/**
 * The subfolder presence a render request is in, or null for the root. Apart from the gateway's own
 * module: the request runtime reads it, and buyer pages' scripts import that runtime.
 */
export function presenceOfRenderRequest(request: Request): string | null {
  const value = request.headers.get(PRESENCE_HEADER);
  return isMarketSubfolder(value) ? value : null;
}

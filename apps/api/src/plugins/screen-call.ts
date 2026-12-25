// The API's own look at a full screen's call, before any route sees it. The
// dashboard makes the call with the person's session, so an address that led
// out of the app's routes would reach whatever that person may do. The call
// says which app's screen it is (route-path.ts), and anywhere else than among
// that app's admin routes it is refused, whatever became of its address.
import { APP_SCREEN_HEADER, appScreenCallStays } from "@scalius/shared/plugins/route-path";

/** The refusal of a full screen's call to `pathname` (without the dashboard's base path), or null. */
export function strayScreenCall(request: Request, pathname: string): Response | null {
  if (appScreenCallStays(request.headers.get(APP_SCREEN_HEADER), pathname)) return null;
  return Response.json(
    { success: false, error: { code: "forbidden", message: "An app's screen reaches only its own routes." } },
    { status: 403, headers: { "Cache-Control": "private, no-store" } },
  );
}

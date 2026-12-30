/**
 * A page drawn in a frame of the dashboard (the editor's canvas, its library,
 * a picture of a theme) takes no focus by itself: the merchant works beside
 * it, and a browser refuses it there and says so on every page. What he opens
 * in the page takes its focus as in the shop. Runs in the gateway on what a
 * browser with a theme preview asks for; a buyer's answer is never read.
 */
import { workersRewriter } from "./html-rewriter";
import { readThemePreviewCookie } from "./theme-preview-cookie";

interface FocusRewriter {
  on(selector: string, handlers: { element(element: { removeAttribute(name: string): void }): void }): FocusRewriter;
  transform(response: Response): Response;
}

/** The preview's page without `autofocus`, in a frame or fetched by the canvas; in a tab of its own it is the shop as it is. */
export function withoutOwnFocus(request: Request, response: Response): Response {
  if (!readThemePreviewCookie(request.headers.get("Cookie")) || request.headers.get("Sec-Fetch-Dest") === "document") return response;
  if (!response.body || !(response.headers.get("Content-Type") ?? "").toLowerCase().includes("text/html")) return response;
  return workersRewriter<FocusRewriter>().on("[autofocus]", { element: (element) => element.removeAttribute("autofocus") }).transform(response);
}

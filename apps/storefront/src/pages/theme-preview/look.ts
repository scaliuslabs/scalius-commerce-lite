// The store's home page in a theme nobody saved: how the Theme page shows a
// merchant his own shop in each theme. Checks and headers are the paint
// route's (lib/theme-preview-post.ts); the page itself is the home page.
import type { APIRoute } from "astro";
import { storefrontPreviewPaintSchema } from "@scalius/shared/storefront-theme";
import { previewDocument } from "@/lib/storefront-theme-context";
import { THEME_PREVIEW_ROUTE_HEADERS, readThemePreviewPost } from "@/lib/theme-preview-post";

export const prerender = false;

export const ALL: APIRoute = async (context) => {
  const post = await readThemePreviewPost(context, storefrontPreviewPaintSchema);
  if (post instanceof Response) return post;
  const { url, request } = context;
  const asked = new Headers(request.headers);
  // Drawn as the editor's canvas is: a picture has no bar to leave the preview.
  asked.set("sec-fetch-dest", "iframe");
  const draw = (at: URL) => {
    previewDocument(context, post.requestTheme.preview!, post.body.theme);
    return context.rewrite(new Request(at, { headers: asked }));
  };
  const home = await draw(new URL("/", url));
  // A shop of one product: its home page is that product's page.
  const next = home.status === 302 ? new URL(home.headers.get("Location") ?? "/", url) : null;
  const page = next && next.origin === url.origin && next.pathname !== "/" ? await draw(next) : home;
  const headers = new Headers(page.headers);
  for (const [name, value] of Object.entries(THEME_PREVIEW_ROUTE_HEADERS)) headers.set(name, value);
  return new Response(page.body, { status: page.status, headers });
};

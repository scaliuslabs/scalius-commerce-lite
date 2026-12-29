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
  previewDocument(context, post.requestTheme.preview!, post.body.theme);
  const { url, request } = context;
  const asked = new Headers(request.headers);
  // Drawn as the editor's canvas is: a picture has no bar to leave the preview.
  asked.set("sec-fetch-dest", "iframe");
  const page = await context.rewrite(new Request(new URL("/", url), { headers: asked }));
  const headers = new Headers(page.headers);
  for (const [name, value] of Object.entries(THEME_PREVIEW_ROUTE_HEADERS)) headers.set(name, value);
  return new Response(page.body, { status: page.status, headers });
};

import type { APIRoute } from "astro";

import { embedThemePreview, themePreviewMethodNotAllowed } from "@/lib/theme-preview-continuation";
import { themePreviewEmbedPage } from "@/lib/theme-preview-embed";

export const prerender = false;

// The theme editor's canvas opens here: the page that takes the session's
// code and shows the last picture of the page being loaded.
export const GET: APIRoute = async () => themePreviewEmbedPage();

export const POST: APIRoute = async ({ request, url }) => embedThemePreview(request, url);

export const ALL: APIRoute = async () => themePreviewMethodNotAllowed();

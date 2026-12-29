/**
 * The first page of the theme editor's canvas (`/theme-preview/embed`): a
 * constant page the dashboard alone may frame. It takes a preview session's
 * one-time code from the dashboard by postMessage (never in a URL) and
 * trades it here for the frame's cookie; every page the editor then frames
 * shows the draft. And while the page its address names (`#/path`) is still
 * on its way, it shows the last picture of it: the page's own HTML without
 * scripts, which the bridge kept in this browser (theme-preview-bridge.ts).
 * On the dashboard's word (`look`) it shows the store's home page in a theme
 * nobody saved, drawn by `/theme-preview/look`: a picture as well.
 * The page holds nothing of the merchant's, so the browser keeps it for a
 * few minutes and the canvas opens on it at once.
 */
import { cspHashSource } from "@scalius/shared/http-security";
import {
  THEME_EDITOR_SOURCE,
  THEME_PREVIEW_CODE,
  THEME_PREVIEW_LOOK_PATH,
  THEME_PREVIEW_PICTURE_KEY,
  THEME_PREVIEW_PICTURES,
  THEME_PREVIEW_SOURCE,
  themeEditorOrigin,
} from "@scalius/shared/theme-editor-bridge";
import { getRuntimeDashboardUrl } from "@/lib/api/runtime";
import { serializeJsonForInlineScript as json } from "@/lib/safe-json";

/** Constant code, named by its hash; the dashboard's origin rides on its element. */
const EMBED_SCRIPT = `(() => {
  const DASHBOARD = document.currentScript.getAttribute("data-dashboard");
  const parent = window.parent;
  if (!DASHBOARD || parent === window) return;
  const post = (message) => parent.postMessage(Object.assign({ source: ${json(THEME_PREVIEW_SOURCE)} }, message), DASHBOARD);
  let traded = false;
  let asked = 0;
  const look = async (theme) => {
    const mine = asked += 1;
    const answer = await fetch(${json(THEME_PREVIEW_LOOK_PATH)}, {
      method: "POST", credentials: "same-origin", cache: "no-store", referrerPolicy: "no-referrer",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ theme }),
    }).catch(() => null);
    if (mine !== asked) return;
    if (!answer || !answer.ok) return post({ type: answer && answer.status === 401 ? "expired" : "render-failed" });
    const html = await answer.text();
    if (mine === asked) await show(html);
  };
  window.addEventListener("message", async (event) => {
    const message = event.data;
    if (event.source !== parent || event.origin !== DASHBOARD || !message || message.source !== ${json(THEME_EDITOR_SOURCE)}) return;
    if (message.type === "look") return look(message.theme);
    if (traded || message.type !== "code") return;
    if (typeof message.code !== "string" || !(new RegExp(${json(THEME_PREVIEW_CODE.source)})).test(message.code)) return;
    traded = true;
    let expiresAt = null;
    try {
      const response = await fetch(location.pathname, {
        method: "POST", credentials: "same-origin", cache: "no-store", referrerPolicy: "no-referrer",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ continuationCode: message.code }),
      });
      if (response.ok) expiresAt = (await response.json()).expiresAt;
    } catch {}
    post({ type: "session", expiresAt });
  });
  const inTime = (work, limit) => Promise.race([work, new Promise((done) => setTimeout(done, limit))]);
  const loaded = (element) => new Promise((done) => { element.addEventListener("load", done); element.addEventListener("error", done); });
  const picture = async () => {
    const path = decodeURIComponent(location.hash.slice(1));
    const kept = await (await caches.open(${json(THEME_PREVIEW_PICTURES)})).match(${json(THEME_PREVIEW_PICTURE_KEY)} + encodeURIComponent(path));
    if (kept) await show(await kept.text());
  };
  const show = async (html) => {
    const page = Document.parseHTMLUnsafe ? Document.parseHTMLUnsafe(html) : new DOMParser().parseFromString(html, "text/html");
    document.replaceChild(document.adoptNode(page.documentElement), document.documentElement);
    await inTime(Promise.all(Array.from(document.querySelectorAll("link[rel=stylesheet]"), (link) => link.sheet || loaded(link))), 1000);
    void document.body.offsetHeight;
    const photos = Array.from(document.images).filter((image) => image.getBoundingClientRect().top < innerHeight);
    await inTime(Promise.all([document.fonts.ready, ...photos.map((image) => image.complete || loaded(image))]), 300);
    post({ type: "picture" });
  };
  picture().catch(() => {});
  post({ type: "embed" });
})();`;

/** The embed page; without a dashboard origin nothing may frame it, and it does nothing. */
export async function themePreviewEmbedPage(): Promise<Response> {
  const dashboard = themeEditorOrigin(getRuntimeDashboardUrl());
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": dashboard ? "private, max-age=600" : "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "noindex, nofollow, noarchive",
    // Its one script by its hash; a kept picture brings the store's own styles, fonts and photos, and no script.
    "Content-Security-Policy": `default-src 'none'; script-src ${await cspHashSource(EMBED_SCRIPT)}; connect-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src * data:; form-action 'none'; base-uri 'none'; frame-ancestors ${dashboard || "'none'"}`,
  });
  if (!dashboard) headers.set("X-Frame-Options", "DENY");
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><script data-dashboard="${dashboard}">${EMBED_SCRIPT}</script></body></html>`,
    { headers },
  );
}

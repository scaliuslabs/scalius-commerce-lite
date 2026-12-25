// The sealed frame an app's own browser code runs in: a pixel on the
// storefront (buyer-events.ts) and a full screen in the dashboard
// (screens.ts). The store writes the document around the app's code, never
// the app, and its policy is the boundary: its `sandbox` gives it an opaque
// origin wherever it is opened (no cookies, storage or same-origin
// requests, no access to the page that frames it), its scripts are only the
// two inline ones named by their hashes, and it reaches only what the caller
// names. The page talks to it over one port it transfers.

import { cspHashSource } from "../http-security";

/** Inline script text the HTML parser cannot end early. */
export function inlineScript(code: string): string {
  return code.replace(/<\/(script)/gi, "<\\/$1").replace(/<!--/g, "<\\!--");
}

/** Inline stylesheet text the HTML parser cannot end early. */
const inlineStyle = (css: string) => css.replace(/<\/(style)/gi, "<\\/$1");

export interface AppFrame {
  title: string;
  /** The app's built code, then the store's runtime that starts it. */
  code: string;
  runtime: string;
  /** Where it may connect; nowhere when empty. */
  connect: readonly string[];
  /** Where its pictures may come from; nowhere when empty. */
  images: readonly string[];
  /** A page people look at, not a hidden frame: its stylesheet and the element it draws in. */
  page?: { css: string; rootId: string };
}

const sources = (list: readonly string[]) => (list.length > 0 ? list.join(" ") : "'none'");

/**
 * What the sandbox of a page people look at allows, on the frame and in its policy. A browser that forbids forms
 * fires no `submit` either, so a barcode reader's Enter would be lost: forms are allowed here, and `form-action 'none'`
 * keeps every one of them from being sent.
 */
export const APP_PAGE_SANDBOX = "allow-scripts allow-forms";

/** The document around an app's code, and the policy it is served with. */
export async function appFrameDocument(frame: AppFrame): Promise<{ html: string; policy: string }> {
  const app = inlineScript(frame.code);
  const policy = [
    `sandbox ${frame.page ? APP_PAGE_SANDBOX : "allow-scripts"}`,
    "default-src 'none'",
    `script-src ${await cspHashSource(app)} ${await cspHashSource(frame.runtime)}`,
    `connect-src ${sources(frame.connect)}`,
    `img-src ${sources(frame.images)}`,
    ...(frame.page ? [`media-src ${sources(frame.images)}`, "style-src 'unsafe-inline'", "font-src data:", "webrtc 'block'", "frame-ancestors 'self'"] : []),
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
  const scripts = `<script>${app}</script><script>${frame.runtime}</script>`;
  const title = frame.title.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const html = frame.page
    ? `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>${inlineStyle(frame.page.css)}</style></head><body><div id="${frame.page.rootId}"></div>${scripts}</body></html>`
    : `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>${scripts}</head></html>`;
  return { html, policy };
}

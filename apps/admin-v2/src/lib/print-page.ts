import { fetchExport } from "~/lib/download-export";

const PRINT_FRAME_MS = 60_000;

/**
 * Prints a page the dashboard did not draw, the API's paper or one an app's
 * screen wrote: in a hidden frame of its own whose sandbox runs no script,
 * sends no form and opens nothing. The dashboard reaches it only to open the
 * print dialog. Its policy comes first, so nothing in the page loads before
 * it: pictures only from `imageHosts`.
 */
export function printPage(html: string, imageHosts: readonly string[]): Promise<void> {
  const policy = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    "font-src data:",
    `img-src data: ${imageHosts.join(" ")}`,
  ].join("; ");
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-same-origin allow-modals");
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  frame.style.cssText = "position:fixed;inset:auto auto 0 0;width:0;height:0;border:0";
  frame.srcdoc = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}">${html}`;
  return new Promise((resolve, reject) => {
    frame.addEventListener("load", () => {
      const page = frame.contentWindow;
      if (!page) return reject(new Error("The page did not open."));
      const done = () => frame.remove();
      page.addEventListener("afterprint", done, { once: true });
      // A browser that never says so (iOS) keeps the page until the paper is out.
      setTimeout(done, PRINT_FRAME_MS);
      page.focus();
      page.print();
      resolve();
    }, { once: true });
    document.body.append(frame);
  });
}

/** Fetches one of the API's papers (a report, a purchase order) and prints it; its one picture is the store's logo. */
export async function printPaper(path: string): Promise<void> {
  await printPage(await (await fetchExport(path)).text(), ["https:", "http:"]);
}

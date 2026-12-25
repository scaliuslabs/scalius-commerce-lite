const PRINT_FRAME_MS = 60_000;

/**
 * Prints a page an app's screen wrote: in a hidden frame of its own whose
 * sandbox runs no script, sends no form and opens nothing. The dashboard
 * reaches it only to open the print dialog. Its policy comes first, so
 * nothing in the page loads before it: pictures only from `imageHosts`.
 */
export function printAppPage(html: string, imageHosts: readonly string[]): Promise<void> {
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

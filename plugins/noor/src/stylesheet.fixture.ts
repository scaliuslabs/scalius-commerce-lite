/** The stylesheet as it is written: every part storefront.css joins, on one line. */
export async function stylesheet(): Promise<string> {
  // Runtime specifiers keep Node types out of this app (it builds for the browser).
  const { readFileSync } = await import(/* @vite-ignore */ ["node", "fs"].join(":")) as { readFileSync(path: URL, encoding: "utf8"): string };
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  return [...read("./storefront.css").matchAll(/@import "(.+?)";/g)].map(([, path]) => read(path!)).join("\n").replace(/\s+/g, " ");
}

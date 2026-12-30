/**
 * A parsed address of this origin as the path a page links or redirects to;
 * null when the path would be read as another site's address: the parser takes
 * dot segments out, so `/.//evil.example/x` becomes `//evil.example/x`.
 */
export function pathOfUrl(url: URL): string | null {
  return url.pathname.startsWith("//") ? null : `${url.pathname}${url.search}${url.hash}`;
}

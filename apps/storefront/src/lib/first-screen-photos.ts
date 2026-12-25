/**
 * Which photos of a page come from the store's own address.
 *
 * Every photo is written with the media address (lib/media-url.ts): the
 * browser gets it from storage's own cache and no Worker runs. A photo of the
 * first screen comes from the store's address instead (`/media/<key>`,
 * lib/media-proxy.ts), so the page's largest paint waits for no second DNS
 * lookup, TLS handshake or connection. Each of those costs a Worker request,
 * so it is only them.
 *
 * The page's own markup says which they are, so a section, a theme, an app or
 * a rich text writes nothing extra and cannot disagree with it: a photo the
 * browser is told to fetch at once. That is an image without `loading="lazy"`
 * and without `fetchpriority="low"`, a preloaded image and a video's poster.
 *
 * A photo has one address on a page, whatever its rendition and wherever it is
 * named (the gallery's data, a card further down): two would download it twice
 * and paint the largest one late.
 */

/** A tag up to its closing bracket; quoted values may hold one. */
const TAG_REST = String.raw`(?:[^"'>]|"[^"]*"|'[^']*')*>`;
const PHOTO_ELEMENTS = new RegExp(
  String.raw`<(script|style|template)\b[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->|<picture\b[\s\S]*?<\/picture\s*>|<(?:img|link|video)\b${TAG_REST}`,
  "gi",
);
const IMAGE_TAG = new RegExp(String.raw`<img\b${TAG_REST}`, "i");
const ATTRIBUTE = /\s([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
const SCRIPT = new RegExp(String.raw`<script\b${TAG_REST}`, "i");

function attributes(tag: string): Map<string, string> {
  return new Map([...tag.matchAll(ATTRIBUTE)].map(([, name, double, single, bare]) => [name!.toLowerCase(), double ?? single ?? bare ?? ""]));
}

/** Whether the browser fetches this element's photo as soon as it reads the page. */
function isFetchedAtOnce(element: string): boolean {
  const tag = /^<picture\b/i.test(element) ? IMAGE_TAG.exec(element)?.[0] : element;
  if (!tag) return false;
  const has = attributes(tag);
  const says = (name: string, value: string) => has.get(name)?.toLowerCase() === value;
  if (/^<link\b/i.test(tag)) return says("rel", "preload") && says("as", "image");
  if (/^<video\b/i.test(tag)) return has.has("poster");
  return !says("loading", "lazy") && !says("fetchpriority", "low");
}

/** A script the browser runs: the page policy names its bytes by hash. A data script (JSON) is only read. */
const isRunScript = (element: string) => !/^application\/(?:ld\+)?json$/i.test(attributes(SCRIPT.exec(element)?.[0] ?? "").get("type") ?? "");

/**
 * The page with its first screen's photos on the store's address. `media` is
 * the media address (`https://cdn.example`), `store` the store's.
 */
export function withFirstScreenPhotos(html: string, media: string, store: string): string {
  // `<media address>/media/<id>.<ext>`: a photo, without the rendition after it.
  const photo = String.raw`${media.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\/(media\/[A-Za-z0-9][A-Za-z0-9/_-]*\.[A-Za-z0-9]{1,10})(?![A-Za-z0-9.])`;
  const PHOTO = new RegExp(photo, "g");
  const own = new Set<string>();
  for (const [element, unseen] of html.matchAll(PHOTO_ELEMENTS)) {
    if (unseen || element.startsWith("<!--") || !isFetchedAtOnce(element)) continue;
    // A video's file keeps the media address; only its poster is a photo.
    const named = /^<video\b/i.test(element) ? attributes(element).get("poster")! : element;
    for (const [, key] of named.matchAll(PHOTO)) own.add(key!);
  }
  if (own.size === 0) return html;
  const move = (text: string) => text.replace(PHOTO, (found, key: string) => (own.has(key) ? `${store}/${key}` : found));
  return html.replace(new RegExp(String.raw`<script\b[\s\S]*?<\/script\s*>|${photo}`, "gi"), (found) => (
    /^<script\b/i.test(found) && isRunScript(found) ? found : move(found)
  ));
}

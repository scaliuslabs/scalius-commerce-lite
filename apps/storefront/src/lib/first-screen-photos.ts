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
 * A page whose main part has none (every photo lazy: an empty cart's popular
 * products, a list of articles) still shows its first ones at once, so they
 * are its first two.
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
/** The photos a page that marks none starts with: a phone's first row of cards. */
const UNMARKED_FIRST = 2;
const IMAGE_TAG = new RegExp(String.raw`<img\b${TAG_REST}`, "i");
const ATTRIBUTE = /\s([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
const SCRIPT = new RegExp(String.raw`<script\b${TAG_REST}`, "i");

function attributes(tag: string): Map<string, string> {
  return new Map([...tag.matchAll(ATTRIBUTE)].map(([, name, double, single, bare]) => [name!.toLowerCase(), double ?? single ?? bare ?? ""]));
}

/** When the browser fetches this element's photo: as it reads the page, near the screen, or after everything else (null: no photo). */
function fetched(element: string): "now" | "lazily" | null {
  const tag = /^<picture\b/i.test(element) ? IMAGE_TAG.exec(element)?.[0] : element;
  if (!tag) return null;
  const has = attributes(tag);
  const says = (name: string, value: string) => has.get(name)?.toLowerCase() === value;
  if (/^<link\b/i.test(tag)) return says("rel", "preload") && says("as", "image") ? "now" : null;
  if (/^<video\b/i.test(tag)) return has.has("poster") ? "now" : null;
  if (says("fetchpriority", "low")) return null;
  return says("loading", "lazy") ? "lazily" : "now";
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
  const main = html.search(/<main\b/i);
  const mainEnd = html.lastIndexOf("</main");
  const inMain = (index: number) => main >= 0 && index > main && index < mainEnd;
  let marked = false;
  const unmarked = new Set<string>();
  for (const { 0: element, 1: unseen, index } of html.matchAll(PHOTO_ELEMENTS)) {
    const when = unseen || element.startsWith("<!--") ? null : fetched(element);
    if (!when) continue;
    // A video's file keeps the media address; only its poster is a photo.
    const named = /^<video\b/i.test(element) ? attributes(element).get("poster")! : element;
    const keys = new Set([...named.matchAll(PHOTO)].map(([, key]) => key!));
    if (keys.size === 0) continue;
    if (when === "now") {
      keys.forEach((key) => own.add(key));
      // A preload in the head is the main part's own photo.
      marked ||= inMain(index) || /^<link\b/i.test(element);
    } else if (inMain(index) && unmarked.size < UNMARKED_FIRST) {
      keys.forEach((key) => unmarked.add(key));
    }
  }
  if (!marked) unmarked.forEach((key) => own.add(key));
  if (own.size === 0) return html;
  const move = (text: string) => text.replace(PHOTO, (found, key: string) => (own.has(key) ? `${store}/${key}` : found));
  return html.replace(new RegExp(String.raw`<script\b[\s\S]*?<\/script\s*>|${photo}`, "gi"), (found) => (
    /^<script\b/i.test(found) && isRunScript(found) ? found : move(found)
  ));
}

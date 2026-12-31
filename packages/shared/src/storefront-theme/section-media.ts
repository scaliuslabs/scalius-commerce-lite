// The media a section names, found by key wherever it sits (its settings, its
// blocks, its style), so a new setting that names a file is checked on save,
// read by the page, previewed and restored without a line here. An app
// section's own values are its app's to read (its declared image fields).
import type { StorefrontSection } from "./sections";

/** Setting keys that hold a media id. */
const MEDIA_KEYS: ReadonlySet<string> = new Set(["image", "phoneImage", "mediaId", "videoId"]);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

function walk(value: unknown, path: string, found: Array<{ path: string; mediaId: string }>): void {
  if (!isRecord(value)) return;
  for (const [key, each] of Object.entries(value)) {
    if (key === "bindings") continue;
    const at = `${path}.${key}`;
    if (typeof each === "string") {
      if (each && MEDIA_KEYS.has(key)) found.push({ path: at, mediaId: each });
    } else walk(each, at, found);
  }
}

/** Every media id a section names, with its path in the section (`settings.slides.0.image`, `style.image`), in document order. */
export function storefrontSectionMedia(section: StorefrontSection): Array<{ path: string; mediaId: string }> {
  const found: Array<{ path: string; mediaId: string }> = [];
  walk(section.style, "style", found);
  if (section.type !== "app") walk(section.settings, "settings", found);
  return found;
}

function without(value: unknown, missing: ReadonlySet<string>): unknown {
  const gone = (id: unknown) => typeof id === "string" && missing.has(id);
  if (Array.isArray(value)) return value.filter((item) => !isRecord(item) || !(gone(item.image) || gone(item.mediaId))).map((item) => without(item, missing));
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, each]) => {
    // An icon that was his own picture becomes the place's own.
    if (key === "icon" && isRecord(each) && gone(each.image)) return [];
    if (!MEDIA_KEYS.has(key) || !gone(each)) return [[key, without(each, missing)]];
    // A section's own `mediaId` is nullable; the others are optional.
    return key === "mediaId" ? [[key, null]] : [];
  }));
}

/**
 * A section without the files in `missing`: a slide, side banner, card or tile
 * that shows one is left out, a section's own picture becomes empty, and an
 * optional one (a phone picture, a background, an icon of his own) goes.
 */
export function storefrontSectionWithoutMedia<Section extends StorefrontSection>(section: Section, missing: ReadonlySet<string>): Section {
  if (!storefrontSectionMedia(section).some(({ mediaId }) => missing.has(mediaId))) return section;
  return {
    ...section,
    ...(section.style ? { style: without(section.style, missing) } : {}),
    ...(section.type === "app" ? {} : { settings: without(section.settings, missing) }),
  } as Section;
}

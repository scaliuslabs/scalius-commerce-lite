import { useQuery, useQueryClient } from "@tanstack/react-query";
import { storefrontLogoColor } from "@scalius/shared/storefront-theme/logo-color";
import { storefrontLogoDrawing, type StorefrontLogoDrawing } from "@scalius/shared/storefront-theme/logo-on-header";
import { useStorefrontUrl } from "~/hooks/use-storefront-url";

/** Enough to tell a logo's colours apart, and nothing to a phone. */
const SIDE = 96;
/** The store's own copy of a file (`/media/<id>.<ext>`, its small rendition): served to any origin, so its pixels may be read. */
const MEDIA_PATH = /\/media\/[A-Za-z0-9][A-Za-z0-9_-]*\.[A-Za-z0-9]{1,10}/;

/** What the dashboard reads from a logo: the store's colour, and how the logo is drawn (which headers it is seen on). */
interface LogoReading { color: string | null; drawing: StorefrontLogoDrawing | null }
const UNREAD: LogoReading = { color: null, drawing: null };
/** A choice waits this long for the logo, then the theme keeps its own header. */
const READ_WITHIN_MS = 4_000;

async function readLogo(src: string): Promise<LogoReading> {
  const image = new Image();
  image.crossOrigin = "anonymous";
  image.src = src;
  await Promise.race([image.decode(), new Promise((_, late) => { setTimeout(() => late(new Error("The logo took too long")), READ_WITHIN_MS); })]);
  const scale = Math.min(1, SIDE / Math.max(image.naturalWidth, image.naturalHeight, 1));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return UNREAD;
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
  return { color: storefrontLogoColor(data), drawing: storefrontLogoDrawing(data, canvas.width) };
}

/** One reading a logo: what cannot be read says nothing, and is not asked again. */
function logoQuery(url: string | null | undefined, storefrontUrl: string | null) {
  const path = url ? MEDIA_PATH.exec(url)?.[0] : undefined;
  const src = path && storefrontUrl ? `${storefrontUrl.replace(/\/$/, "")}${path}` : null;
  return { queryKey: ["logo", src], queryFn: () => (src ? readLogo(src).catch(() => UNREAD) : UNREAD), enabled: src !== null, staleTime: Infinity, retry: false };
}

/** What the logo at `url` (a file of the store) says; nothing until it is read, and where it cannot be. */
export function useLogo(url: string | null | undefined): LogoReading {
  const { storefrontUrl } = useStorefrontUrl();
  return useQuery(logoQuery(url, storefrontUrl)).data ?? UNREAD;
}

/** Reads a logo when it is needed: one just picked, or one a choice must not run ahead of. */
export function useReadLogo(): (url: string | null | undefined) => Promise<LogoReading> {
  const queryClient = useQueryClient();
  const { storefrontUrl } = useStorefrontUrl();
  return async (url) => {
    const query = logoQuery(url, storefrontUrl);
    return query.enabled ? queryClient.fetchQuery(query) : UNREAD;
  };
}

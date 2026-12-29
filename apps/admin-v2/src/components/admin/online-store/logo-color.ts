import { useQuery } from "@tanstack/react-query";
import { storefrontLogoColor } from "@scalius/shared/storefront-theme/logo-color";
import { useStorefrontUrl } from "~/hooks/use-storefront-url";

/** Enough to tell a logo's colours apart, and nothing to a phone. */
const SIDE = 96;
/** The store's own copy of a file (`/media/<id>.<ext>`, its small rendition): served to any origin, so its pixels may be read. */
const MEDIA_PATH = /\/media\/[A-Za-z0-9][A-Za-z0-9_-]*\.[A-Za-z0-9]{1,10}/;

async function readLogoColor(src: string): Promise<string | null> {
  const image = new Image();
  image.crossOrigin = "anonymous";
  image.src = src;
  await image.decode();
  const scale = Math.min(1, SIDE / Math.max(image.naturalWidth, image.naturalHeight, 1));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return storefrontLogoColor(context.getImageData(0, 0, canvas.width, canvas.height).data);
}

/** The colour of the logo at `url` (a file of the store); null until it is read, and where it cannot be. */
export function useLogoColor(url: string | null | undefined): string | null {
  const { storefrontUrl } = useStorefrontUrl();
  const path = url ? MEDIA_PATH.exec(url)?.[0] : undefined;
  const src = path && storefrontUrl ? `${storefrontUrl.replace(/\/$/, "")}${path}` : null;
  const { data } = useQuery({
    queryKey: ["logo-color", src],
    queryFn: () => readLogoColor(src!).catch(() => null),
    enabled: src !== null,
    staleTime: Infinity,
    retry: false,
  });
  return data ?? null;
}

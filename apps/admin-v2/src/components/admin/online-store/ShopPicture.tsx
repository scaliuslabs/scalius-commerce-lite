/**
 * The merchant's own home page in a theme he has not chosen, as a phone shows
 * it: the storefront's own drawing of an unsaved theme document, small and
 * still (ShopFrame). Until it is there, and whenever the store cannot draw it,
 * the theme's sketch stands in its place, in the same box.
 */
import { Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import type { StorefrontThemeDocument } from "@scalius/shared/storefront-theme";
import { cn } from "@scalius/shared/utils";
import { lazyQuiet } from "~/lib/lazy";

const ShopFrame = lazyQuiet(() => import("./ShopFrame").then((module) => ({ default: module.ShopFrame })));

export function ShopPicture({ theme, draftRevision, sketch, name, className }: {
  theme: StorefrontThemeDocument;
  /** The saved draft whose preview session draws it. */
  draftRevision: number;
  sketch: ReactNode;
  /** What it is a picture of. */
  name: string;
  className?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [drawn, setDrawn] = useState(false);

  useEffect(() => {
    const seen = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) setNear(true); }, { rootMargin: "200px" });
    seen.observe(box.current!);
    return () => seen.disconnect();
  }, []);

  return (
    <div ref={box} data-shop-picture={drawn ? "drawn" : "sketch"} className={cn("relative aspect-390/664 w-full overflow-hidden rounded-lg border border-border bg-muted", className)}>
      <div aria-hidden="true" className={cn("absolute inset-0 transition-opacity duration-200 motion-reduce:transition-none", drawn && "opacity-0")}>{sketch}</div>
      {near && draftRevision > 0 ? (
        <Suspense fallback={null}><ShopFrame theme={theme} draftRevision={draftRevision} name={name} drawn={drawn} onDrawn={() => setDrawn(true)} /></Suspense>
      ) : null}
    </div>
  );
}

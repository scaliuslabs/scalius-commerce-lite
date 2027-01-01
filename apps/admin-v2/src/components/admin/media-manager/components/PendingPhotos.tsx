import { useCallback, useEffect, useState } from "react";
import { toast } from "~/lib/toast";
import { Button } from "~/components/ui/button";
import { useMessages } from "~/i18n";
import { mediaMessages } from "~/i18n/media";
import { MediaApiClient } from "../api";
import { failedHere, PASS_EVENT, renderPendingRenditions } from "../utils/render-pending-renditions";

const COUNT_LIMIT = 100;

/**
 * Says that photos which came without their smaller sizes (an import, an app)
 * still wait for them, until none does. An open dashboard tab makes them by
 * itself (PendingRenditionsLoader); the button is for who won't wait for it.
 * Buyers see the large original meanwhile.
 */
export function PendingPhotos({ onOptimized }: { onOptimized: () => void }) {
  const t = useMessages(mediaMessages);
  const [pending, setPending] = useState<{ count: number; more: boolean } | null>(null);
  const [done, setDone] = useState<number | null>(null);

  const countPending = useCallback(async () => {
    try {
      const page = await MediaApiClient.fetchFilesMissingVariants(undefined, COUNT_LIMIT, "renditions");
      setPending({ count: page.files.filter((file) => !failedHere.has(file.id)).length, more: page.pagination.hasMore });
    } catch {
      setPending(null);
    }
  }, []);

  useEffect(() => {
    const count = () => void countPending();
    count();
    window.addEventListener(PASS_EVENT, count);
    return () => window.removeEventListener(PASS_EVENT, count);
  }, [countPending]);

  if (!pending?.count && done === null) return null;

  const optimize = async () => {
    let optimized = 0;
    let failed = 0;
    const skip = new Set<string>();
    setDone(0);
    const { more } = await renderPendingRenditions({
      limit: Number.POSITIVE_INFINITY,
      only: "renditions",
      skip,
      onImage: (outcome) => {
        if (outcome === "rendered") optimized += 1;
        else failed += 1;
        setDone(optimized + failed);
      },
    }).catch(() => ({ more: true }));
    skip.forEach((id) => failedHere.add(id));
    if (failed) toast.error(t("optimizePartial", { done: optimized, failed }), { description: t("optimizePartialHelp") });
    else if (optimized) toast.success(optimized === 1 ? t("optimizedOne") : t("optimizedMany", { count: optimized }));
    else if (more) toast.error(t("serverError"));
    setDone(null);
    onOptimized();
    await countPending();
  };

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-2">
      <p className="min-w-0 flex-1 basis-64 text-body text-muted-foreground">
        {done !== null
          ? t("optimizing", { count: done })
          : t(pending?.more ? "pendingPhotosMore" : "pendingPhotos", { count: pending?.count ?? 0 })}
      </p>
      <Button type="button" variant="outline" size="sm" loading={done !== null} onClick={() => void optimize()}>{t("optimizeNow")}</Button>
    </div>
  );
}

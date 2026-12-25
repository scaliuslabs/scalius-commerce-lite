import { useEffect, useState, type ReactNode } from "react";
import { classifyFailure, retriesWhenOnline } from "~/components/admin/states/failure";
import { InlineError } from "~/components/admin/states/InlineError";
import { useRetryWhenOnline } from "~/components/admin/states/online-status";

type Parts = typeof import("./parcel-parts");
let loaded: Parts | null = null;

/**
 * A place of the order that needs what a parcel asks (`parcel-parts`), drawn
 * once that is there. When it does not come the order stays and this place
 * says so. Not `React.lazy`: that keeps a failed answer for ever, and throws
 * it at the whole order. "Try again" asks anew; when that fails too, a new
 * version has replaced the file, so the next press loads the page.
 */
export function ParcelPart({ waiting = null, children }: { waiting?: ReactNode; children: (parts: Parts) => ReactNode }) {
  const [parts, setParts] = useState(loaded);
  const [tries, setTries] = useState(1);
  const [failure, setFailure] = useState<{ error: unknown; of: number } | null>(null);
  useEffect(() => {
    if (parts) return;
    let shown = true;
    import("./parcel-parts").then((module) => {
      loaded = module;
      if (shown) setParts(module);
    }, (error: unknown) => {
      if (shown) setFailure({ error, of: tries });
    });
    return () => { shown = false; };
  }, [parts, tries]);
  const failed = !parts && failure?.of === tries ? failure : null;
  const kind = failed && classifyFailure(failed.error);
  const again = () => {
    if (kind === "updated" && tries > 1) window.location.reload();
    else setTries(tries + 1);
  };
  useRetryWhenOnline(again, kind !== null && retriesWhenOnline(kind));
  if (parts) return children(parts);
  return failed ? <InlineError error={failed.error} onRetry={again} /> : waiting;
}

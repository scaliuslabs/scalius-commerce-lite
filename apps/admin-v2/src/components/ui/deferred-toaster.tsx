import { Suspense, useEffect, useState } from "react";
import { lazyQuiet } from "~/lib/lazy";

const Toaster = lazyQuiet(() => import("./sonner").then((module) => ({ default: module.Toaster })));

export function DeferredToaster() {
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  if (!mounted) return null;

  return (
    <Suspense fallback={null}>
      <Toaster />
    </Suspense>
  );
}

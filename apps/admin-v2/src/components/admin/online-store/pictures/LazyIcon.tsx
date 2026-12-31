import { Suspense, type ComponentProps } from "react";
import { cn } from "@scalius/shared/utils";
import { lazy } from "~/lib/lazy";

const IconDrawing = lazy(() => import("./IconDrawing"));

/** An icon of the store in a form that does not hold the drawings: its place is there from the start. */
export function LazyIcon(props: ComponentProps<typeof IconDrawing>) {
  return <Suspense fallback={<span className={cn("block size-5", props.className)} aria-hidden="true" />}><IconDrawing {...props} /></Suspense>;
}

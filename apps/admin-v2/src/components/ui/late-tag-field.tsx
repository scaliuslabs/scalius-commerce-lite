// `TagField` where it is not what the page is opened for (an article's tags, one
// country's postal codes): its code loads with the first field drawn, not with
// the page.
import { Suspense, type ComponentProps } from "react";
import { Input } from "./input";
import type * as Fields from "./tag-field";
import { lazy } from "~/lib/lazy";

const Field = lazy(() => import("./tag-field").then((module) => ({ default: module.TagField })));

export function LateTagField(props: ComponentProps<typeof Fields.TagField>) {
  return <Suspense fallback={<Input disabled aria-busy="true" />}><Field {...props} /></Suspense>;
}

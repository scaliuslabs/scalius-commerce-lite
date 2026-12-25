// `StoreInstantInput` for a form that seldom shows it (a scheduled page): the
// calendar and the store's clock load with the first field drawn, not with the page.
import { lazy, Suspense, type ComponentProps } from "react";
import type * as Fields from "./date-time-input";
import { Input } from "./input";

const Field = lazy(() => import("./date-time-input").then((module) => ({ default: module.StoreInstantInput })));

export function StoreInstantInput(props: ComponentProps<typeof Fields.StoreInstantInput>) {
  return <Suspense fallback={<Input disabled aria-busy="true" />}><Field {...props} /></Suspense>;
}

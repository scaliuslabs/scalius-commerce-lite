// The choice of a layout in every form: a product's page, the products of a
// category, a listing, a page or a post. The choice itself, with a picture of
// each layout (LayoutChoice), comes beside the store's layouts, which it waits
// for anyway: a form carries neither to open.
import { Suspense, useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Field, ReadOnlyValue } from "~/components/ui/field";
import { Skeleton } from "~/components/ui/skeleton";
import { useMessages } from "~/i18n";
import { layoutMessages } from "~/i18n/layouts";
import { themeLayoutsQueryOptions, type ThemeLayout } from "~/lib/api-query-options/layouts";
import { ahead } from "~/lib/ahead";
import { lazy } from "~/lib/lazy";

const loadChoice = ahead(() => import("./LayoutChoice"));
const LayoutChoice = lazy(() => loadChoice().then((module) => ({ default: module.LayoutChoice })));

/** A category above the thing, and the layout it gives the products below it. */
export interface LayoutCategory {
  name: string;
  layout: string | null;
}

export interface LayoutFieldProps {
  kind: ThemeLayout["kind"];
  /** What the thing names: a layout's id, "default", or null to follow. */
  value: string | null;
  onChange: (value: string | null) => void;
  /** The categories a null follows, the nearest first (null: several products, each its own); absent where a null is the theme's default. */
  follows?: { categories: readonly LayoutCategory[] | null; label: "sameAsCategory" | "sameAsParent" };
  /** The kinds of thing this is, which a ready-made layout may suit by itself. */
  suits?: ReadonlyArray<ThemeLayout["suits"][number]>;
  /** Its public address, once shoppers can open it. */
  path?: string | null;
  label?: string;
  help?: string;
  readOnly?: boolean;
}

export function LayoutField(props: LayoutFieldProps) {
  const t = useMessages(layoutMessages);
  const { data, isError } = useQuery(themeLayoutsQueryOptions());
  // Waited for here, with the layouts: a placeholder React shows for it would stay 300 ms (lib/ahead.ts).
  const [asked, setAsked] = useState(false);
  useEffect(() => { loadChoice().then(() => setAsked(true), () => setAsked(true)); }, []);
  const label = props.label ?? t("layout");
  if (isError) return <ReadOnlyValue label={label} value={t("loadFailed")} />;
  // As tall as what comes: the control, and under it the picture of what shoppers see.
  const waiting = (
    <div className="space-y-3" aria-busy="true">
      <Field label={label} help={props.readOnly ? undefined : props.help}><Skeleton className="h-11 w-full sm:pointer-fine:h-9" /></Field>
      {props.follows?.categories === null && props.value === null ? null : <Skeleton className="aspect-4/3 w-24" />}
    </div>
  );
  return <Suspense fallback={waiting}>{data && asked ? <LayoutChoice {...props} label={label} data={data} /> : waiting}</Suspense>;
}

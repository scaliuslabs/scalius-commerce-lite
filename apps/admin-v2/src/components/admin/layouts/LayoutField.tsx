// The choice of a layout in every form: a product's page, the products of a
// category, a listing, a page or a post. The list shows each layout's own
// picture and whom it is for; under it stands what shoppers see now and why (a
// product may follow its category), decided by the shop's own rule
// (`chooseStorefrontLayout`), with a way to see it on the shop's own page.
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ExternalLink } from "lucide-react";
import { chooseStorefrontLayout, type StorefrontLayoutMeaning } from "@scalius/shared/storefront-theme/layout-choice";
import { storefrontLayoutPreviewPath } from "@scalius/shared/storefront-cache-path";
import { Button } from "~/components/ui/button";
import { Field, ReadOnlyValue } from "~/components/ui/field";
import { SearchableSelect, type SearchableSelectOption } from "~/components/ui/searchable-select";
import { Skeleton } from "~/components/ui/skeleton";
import { useOpenThemePreview } from "~/components/admin/online-store/theme-preview";
import { usePermissions } from "~/contexts/PermissionContext";
import { useMessages } from "~/i18n";
import { layoutMessages } from "~/i18n/layouts";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { themeLayoutsQueryOptions, type ThemeLayout } from "~/lib/api-query-options/layouts";
import { toast } from "~/lib/toast";
import { LayoutPicture } from "./LayoutPicture";

const DEFAULT = "default";

/** A category above the thing, and the layout it gives the products below it. */
export interface LayoutCategory {
  name: string;
  layout: string | null;
}

interface LayoutFieldProps {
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

export function LayoutField({ kind, value, onChange, follows, suits = [], path = null, label, help, readOnly = false }: LayoutFieldProps) {
  const t = useMessages(layoutMessages);
  const { data, isError } = useQuery(themeLayoutsQueryOptions());
  const name = label ?? t("layout");
  if (isError) return <ReadOnlyValue label={name} value={t("loadFailed")} />;
  if (!data) return <Field label={name}><Skeleton className="h-24 w-full" /></Field>;

  const layouts = data.layouts.filter((layout) => layout.kind === kind);
  const byId = new Map(layouts.map((layout) => [layout.id, layout]));
  // As the shop reads an id: what is only in the draft is not there yet, and a removed one passes on.
  const means = (id: string): StorefrontLayoutMeaning => {
    if (id === DEFAULT) return "default";
    const layout = byId.get(id);
    if (layout?.state === "live") return { id };
    if (layout?.state !== "gone" || layout.use === null) return layout?.state === "gone" ? "follow" : null;
    return layout.use === id ? null : means(layout.use);
  };
  const suited = layouts.find((layout) => layout.state === "live" && layout.suits.some((suit) => suits.includes(suit)))?.id ?? null;
  const decision = chooseStorefrontLayout({ named: [value, ...(follows?.categories ?? []).map((category) => category.layout)], means, suited });
  const shown = byId.get(decision.id ?? DEFAULT);
  const chosen = value === null ? null : byId.get(value) ?? null;
  const draftOnly = chosen?.state === "draft";
  const lost = value !== null && value !== DEFAULT && !draftOnly && means(value) !== "default" && decision.id !== value;
  const why = decision.from === "category" ? t("fromCategory", { name: follows!.categories![decision.at! - 1]!.name })
    : decision.from === "automatic" ? t("fromKind")
      : decision.id === null ? t("fromTheme") : shown?.for ?? null;
  const note = lost ? t("gone", { name: chosen?.name ?? value, other: shown?.name ?? t("themeDefault") }) : draftOnly ? t("draftOnly") : null;

  const option = (layout: ThemeLayout, group: string): SearchableSelectOption => ({
    value: layout.id,
    label: layout.name,
    ...(layout.for ? { description: layout.for } : {}),
    group,
    picture: layout.sketch ? <LayoutPicture sketch={layout.sketch} className="w-14" /> : undefined,
  });
  const usual = byId.get(DEFAULT);
  const usualPicture = usual?.sketch ? <LayoutPicture sketch={usual.sketch} className="w-14" /> : undefined;
  const offered = layouts.filter((layout) => layout.state !== "gone" && layout.id !== DEFAULT);
  const options: SearchableSelectOption[] = [
    { value: "", label: follows ? t(follows.label) : t("themeDefault"), ...(follows ? {} : { picture: usualPicture }) },
    ...(follows ? [{ value: DEFAULT, label: t("themeDefault"), picture: usualPicture }] : []),
    ...(value !== null && value !== DEFAULT && !offered.some((layout) => layout.id === value) ? [{ value, label: t("goneOption", { name: chosen?.name ?? value }) }] : []),
    ...offered.filter((layout) => layout.source === "own").map((layout) => option(layout, t("yours"))),
    ...offered.filter((layout) => layout.source === "ready").map((layout) => option(layout, t("ready"))),
  ];

  const picture = draftOnly ? chosen : shown;
  const pictured = picture?.id === DEFAULT ? t("themeDefault") : picture?.name;
  const picked = options.find((each) => each.value === (value ?? ""))?.label ?? value;
  return (
    <div className="space-y-3">
      {readOnly ? <ReadOnlyValue label={name} value={picked} /> : (
        <Field label={name} help={help}>
          <SearchableSelect value={value ?? ""} onValueChange={(next) => onChange(next || null)} options={options} triggerClassName="w-full" />
        </Field>
      )}
      {follows?.categories === null && value === null ? null : <div className="flex items-start gap-3">
        {picture?.sketch ? <LayoutPicture sketch={picture.sketch} className="w-24" /> : null}
        <div className="min-w-0 space-y-1">
          {/* The field above names it already, unless shoppers see another one. */}
          {pictured !== picked ? <p className="text-body font-medium">{pictured}</p> : null}
          <p className="text-body text-muted-foreground">{note ?? why}</p>
          {path && !lost ? <SeeInShop path={path} layout={draftOnly ? value : decision.id} revisions={data} draft={draftOnly} /> : null}
        </div>
      </div>}
    </div>
  );
}

/** Opens the thing's own page in the shop drawn in a layout, before anything is saved. */
function SeeInShop({ path, layout, revisions, draft }: { path: string; layout: string | null; revisions: { publishedRevision: number; draftRevision: number }; draft: boolean }) {
  const t = useMessages(layoutMessages);
  const { hasPermission } = usePermissions();
  const openPreview = useOpenThemePreview();
  const [opening, setOpening] = useState(false);
  // The live theme as shoppers have it, unless the layout is only in the draft; a store that never saved a theme has neither.
  const live = !draft && revisions.publishedRevision > 0;
  if (!hasPermission(ADMIN_PERMISSIONS.SETTINGS_GENERAL_VIEW) || (!live && revisions.draftRevision < 1)) return null;
  const open = async () => {
    setOpening(true);
    const result = await openPreview(revisions.draftRevision, storefrontLayoutPreviewPath(path, layout ?? DEFAULT), "full", live ? revisions.publishedRevision : undefined);
    setOpening(false);
    if (result !== "opened") toast.error(t("previewFailed"));
  };
  return <Button type="button" variant="link" loading={opening} onClick={() => void open()}>{t("seeInShop")}<ExternalLink aria-hidden="true" /></Button>;
}

/** Making a layout (a copy of one there is, under its own name) and deleting one (what its things use instead). */
import { useState } from "react";
import {
  STOREFRONT_DEFAULT_LAYOUT,
  STOREFRONT_LAYOUT_NAME_MAX,
  storefrontLayoutList,
  storefrontLayoutName,
  type StorefrontLayoutOption,
  type StorefrontPageTemplate,
} from "@scalius/shared/storefront-theme";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Field } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { getLocale, useMessages } from "~/i18n";
import { resourceMessages } from "~/i18n/resource";
import { fieldErrorMessages } from "~/i18n/save-bar";
import { themeEditorFull } from "~/i18n/theme-editor-panes";
import type { Theme } from "../theme-fields";
import { layoutOptions } from "./layout-options";
import { useLayoutUses } from "./LayoutPane";

export function NewLayoutDialog({ theme, kind, from, onCreate, onClose }: {
  theme: Theme;
  kind: StorefrontPageTemplate;
  /** The layout on the canvas: a new one starts as its copy. */
  from: string;
  onCreate: (name: string, from: string) => void;
  onClose: () => void;
}) {
  const t = useMessages(themeEditorFull);
  const required = useMessages(fieldErrorMessages);
  const [name, setName] = useState("");
  const [source, setSource] = useState(from);
  const [tried, setTried] = useState(false);
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("layoutNew")}</DialogTitle>
          <DialogDescription>{t(`layoutNewHelp_${kind}`)}</DialogDescription>
        </DialogHeader>
        <form
          id="new-layout-form"
          method="post"
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim()) return onCreate(name.trim(), source);
            setTried(true);
            document.getElementById("new-layout-name")?.focus();
          }}
        >
          <Field id="new-layout-name" label={t("layoutName")} help={t("layoutNameHelp")} error={tried && !name.trim() ? required("required") : undefined}>
            <Input id="new-layout-name" value={name} maxLength={STOREFRONT_LAYOUT_NAME_MAX} placeholder={t(`layoutNameExample_${kind}`)} onChange={(event) => setName(event.target.value)} autoFocus />
          </Field>
          <Field id="new-layout-from" label={t("layoutFrom")}>
            <SearchableSelect id="new-layout-from" value={source} onValueChange={setSource} options={layoutOptions(theme, kind, t)} triggerClassName="w-full" />
          </Field>
        </form>
        <DialogFooter>
          <Button type="submit" form="new-layout-form">{t("layoutAdd")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** As if none had been chosen: what the thing's category says, then the theme. */
const FOLLOW = "follow";

export function RemoveLayoutDialog({ theme, layout, onRemove, onClose }: {
  theme: Theme;
  layout: StorefrontLayoutOption;
  /** `use`: what its things use instead; null: as if they had chosen none. */
  onRemove: (inUse: boolean, use: string | null) => void;
  onClose: () => void;
}) {
  const t = useMessages(themeEditorFull);
  const words = useMessages(resourceMessages);
  const { known, count, text } = useLayoutUses(layout.kind, layout.id);
  const [use, setUse] = useState(FOLLOW);
  const name = storefrontLayoutName(layout, getLocale());
  // Back to the original keeps the id, so nothing needs another layout.
  const asks = !layout.changed && (count > 0 || !known);
  const others = storefrontLayoutList(theme, layout.kind).filter((each) => each.id !== layout.id);
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t(layout.changed ? "layoutResetTitle" : "layoutRemoveTitle", { name })}</DialogTitle>
          <DialogDescription>
            {layout.changed ? t("layoutResetBody") : count > 0 ? t("layoutRemoveUsed", { things: text }) : t("layoutRemoveBody")}
          </DialogDescription>
        </DialogHeader>
        {asks ? (
          <Field id="layout-instead" label={t("layoutInstead")}>
            <SearchableSelect
              id="layout-instead"
              value={use}
              onValueChange={setUse}
              triggerClassName="w-full"
              options={[
                { value: FOLLOW, label: t(layout.kind === "product" ? "layoutFollowCategory" : "layoutFollow") },
                ...layoutOptions(theme, layout.kind, t).filter((option) => others.some((each) => each.id === option.value && each.id !== STOREFRONT_DEFAULT_LAYOUT)),
              ]}
            />
          </Field>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>{words("cancel")}</Button>
          <Button type="button" variant={layout.changed ? "default" : "destructive"} onClick={() => onRemove(asks, use === FOLLOW ? null : use)}>{t(layout.changed ? "layoutReset" : "layoutRemove")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

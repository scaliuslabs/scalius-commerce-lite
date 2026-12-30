import { useEffect, useMemo, useRef, useState } from "react";
import { announceSave, presenceKey } from "~/lib/realtime/store";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleAlert } from "lucide-react";
import {
  getApiV1AdminNavigationMenusByMenuIdItemsByItemId,
  patchApiV1AdminNavigationMenusByMenuIdItemsByItemId,
  postApiV1AdminNavigationMenusByMenuIdItems,
} from "@scalius/api-client/sdk";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { Checkbox } from "~/components/ui/checkbox";
import { ChoiceField } from "~/components/ui/field";
import { apiData } from "~/lib/api";
import type {
  NavigationItemDraft,
  NavigationMenuItemRow,
  NavigationResourceType,
} from "~/lib/api-query-options/navigation";
import { navigationMenuQueryOptions, themeWorkspaceQueryOptions, type NavigationMenuRecord } from "~/lib/api-query-options/online-store";
import { queryKeys } from "~/lib/query-keys";
import { useMessages } from "~/i18n";
import { onlineStoreMessages } from "~/i18n/online-store";
import { ConfirmDialog } from "~/components/admin/shared/ConfirmDialog";
import { useDirtyDialogClose } from "~/components/admin/shared/use-dirty-dialog-close";
import { LANDING_PAGE_OPTION, LandingPageLinks } from "./landing-page-links";
import { NavigationResourcePicker } from "./NavigationResourcePicker";
import { actionErrorText, Field, isWebAddress, normalizeWebAddress } from "./shared";
import { SaveConflict } from "~/components/admin/shared/save-errors";
import { useRecordDraft } from "~/hooks/use-record-draft";

type SystemKey = Extract<NavigationItemDraft["target"], { type: "system" }>["key"];
const SYSTEM_PAGES: SystemKey[] = ["home", "catalog", "search", "account", "cart", "checkout", "order_lookup"];
const RESOURCE_TYPES: NavigationResourceType[] = ["category", "collection", "product", "page"];
const LINK_TYPES = ["system", ...RESOURCE_TYPES, "external_url", "internal_path", "label"] as const;
type LinkType = (typeof LINK_TYPES)[number];

const EMPTY_DRAFT: NavigationItemDraft = {
  label: "",
  labelMode: "custom",
  target: { type: "system", key: "home" },
  openInNewTab: false,
  isEnabled: true,
};

function draftFromRow(item: NavigationMenuItemRow): NavigationItemDraft {
  const base = {
    label: item.label,
    labelMode: item.labelMode,
    openInNewTab: item.openInNewTab,
    isEnabled: item.isEnabled,
  };
  if ((RESOURCE_TYPES as string[]).includes(item.targetType)) {
    return {
      ...base,
      target: {
        type: "resource",
        resourceType: item.targetType as NavigationResourceType,
        resourceId: item.targetId ?? "",
        ...(item.targetQuery ? { query: item.targetQuery } : {}),
      },
    };
  }
  const custom = { ...base, labelMode: "custom" as const };
  if (item.targetType === "system") {
    return { ...custom, target: { type: "system", key: (item.targetValue ?? "home") as SystemKey } };
  }
  if (item.targetType === "internal_path") {
    return { ...custom, target: { type: "internal_path", path: item.targetValue ?? "/" } };
  }
  if (item.targetType === "external_url") {
    return { ...custom, target: { type: "external_url", url: item.targetValue ?? "" } };
  }
  return { ...custom, target: { type: "label" } };
}

function targetFor(type: LinkType): NavigationItemDraft["target"] {
  if ((RESOURCE_TYPES as string[]).includes(type)) {
    return { type: "resource", resourceType: type as NavigationResourceType, resourceId: "" };
  }
  if (type === "system") return { type: "system", key: "home" };
  if (type === "external_url") return { type: "external_url", url: "" };
  if (type === "internal_path") return { type: "internal_path", path: "/" };
  return { type: "label" };
}

/** Which item the dialog edits: an existing id, or "new" (optionally under a parent). */
export interface MenuItemTarget {
  itemId: string;
  parentId?: string;
}

/** The item as the menu held it at `revision`: a menu's items share its version. */
interface MenuItemRecord {
  item: NavigationMenuItemRow | null;
  revision: number;
}

const menuItemQuery = (menuId: string, itemId: string, revision: number) => queryOptions({
  queryKey: [...queryKeys.navigation.menu(menuId), "item", itemId, revision],
  queryFn: async (): Promise<MenuItemRecord> => ({
    item: (await apiData(getApiV1AdminNavigationMenusByMenuIdItemsByItemId({ path: { menuId, itemId } }))).item,
    revision,
  }),
});

function ItemForm({
  menuId,
  target: { itemId, parentId },
  record,
  onClose,
  onSaved,
  onStateChange,
}: {
  menuId: string;
  target: MenuItemTarget;
  record: MenuItemRecord;
  onClose: () => void;
  onSaved: (revision: number) => void;
  /** Tells the dialog whether closing would lose edits. */
  onStateChange: (state: { dirty: boolean; busy: boolean }) => void;
}) {
  const t = useMessages(onlineStoreMessages);
  const editing = itemId !== "new";
  const queryClient = useQueryClient();
  const savedRevision = useRef(0);
  const { draft, setDraft, entry } = useRecordDraft(record, {
    toDraft: (from) => from?.item ? draftFromRow(from.item) : EMPTY_DRAFT,
    revisionOf: (from) => from.revision,
    latest: async () => {
      const { revision } = await queryClient.fetchQuery({ ...navigationMenuQueryOptions(menuId), staleTime: 0 });
      return editing ? queryClient.fetchQuery({ ...menuItemQuery(menuId, itemId, revision), staleTime: 0 }) : { item: null, revision };
    },
    send: async ({ target, ...item }, from) => {
      const body = {
        ...item,
        target: target.type === "external_url" ? { ...target, url: normalizeWebAddress(target.url) } : target,
        expectedRevision: from!.revision,
      };
      const saved = await apiData(editing
        ? patchApiV1AdminNavigationMenusByMenuIdItemsByItemId({ path: { menuId, itemId }, body })
        : postApiV1AdminNavigationMenusByMenuIdItems({ path: { menuId }, body: { ...body, parentId: parentId ?? null } }));
      announceSave(presenceKey("menu", menuId), saved.revision);
      savedRevision.current = saved.revision;
    },
    // A link's kind and its address are one choice.
    coupled: { target: ["target"] },
    fields: (path) => ({ label: "menu-item-label", target: "menu-item-link-type" } as Record<string, string>)[path],
  });
  const { dirty, saving: busy } = entry;
  useEffect(() => onStateChange({ dirty, busy }), [dirty, busy, onStateChange]);
  const [error, setError] = useState<string>();
  const target = draft.target;
  const linkType: LinkType = target.type === "resource" ? target.resourceType : target.type;
  const [urlLeft, setUrlLeft] = useState(false);
  const urlValid = target.type !== "external_url" || isWebAddress(target.url);
  const resourceMissing = target.type === "resource" && !target.resourceId;
  // Pressing Add says what is missing and goes there; a greyed-out button would keep the reason to itself.
  const [tried, setTried] = useState(false);
  const firstProblem = !draft.label.trim() ? "menu-item-label" : resourceMissing ? "menu-item-resource" : urlValid ? null : "menu-item-url";
  // The live theme's landing pages: a menu is live at once, so a page still in the draft would open nothing.
  const { data: theme } = useQuery({ ...themeWorkspaceQueryOptions(), enabled: linkType === "page" });
  const landingPages = useMemo(
    () => Object.entries(theme?.published.theme.pages.landing ?? {}).map(([slug, page]) => ({ slug, title: page.title })),
    [theme],
  );
  const setTarget = (next: NavigationItemDraft["target"]) => setDraft((current) => ({ ...current, target: next }));

  const save = async () => {
    setError(undefined);
    try {
      await entry.save();
      onSaved(savedRevision.current);
    } catch (failure) {
      // Errors that block the edit stay in the dialog, above the fields.
      setError(failure instanceof SaveConflict ? failure.message : actionErrorText(failure));
    }
  };

  return (
    <form
      method="post"
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy) return;
        if (firstProblem) {
          setTried(true);
          document.getElementById(firstProblem)?.focus();
        } else void save();
      }}
    >
      {error ? (
        <Alert variant="destructive">
          <CircleAlert aria-hidden="true" />
          <AlertTitle>{t("saveFailed")}</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      <Field id="menu-item-label" label={t("itemLabel")} error={draft.label.trim() ? undefined : t("itemLabelRequired")}>
        <Input
          id="menu-item-label"
          value={draft.label}
          maxLength={100}
          autoFocus
          onChange={(event) => setDraft((current) => ({ ...current, label: event.target.value, labelMode: "custom" }))}
        />
      </Field>
      <Field id="menu-item-link-type" label={t("linkTo")}>
        <SearchableSelect
          id="menu-item-link-type" value={linkType} onValueChange={(value) => setTarget(targetFor(value as LinkType))}
          triggerClassName="w-full"
          options={LINK_TYPES.map((type) => ({ value: type, label: t(`link_${type}`) }))}
        />
      </Field>
      {target.type === "resource" ? (
        <LandingPageLinks.Provider value={landingPages}>
        <NavigationResourcePicker
          key={target.resourceType}
          id="menu-item-resource"
          type={target.resourceType}
          value={target.resourceId}
          invalid={tried && resourceMissing}
          fallbackLabel={editing ? draft.label : undefined}
          onValueChange={({ id: resourceId, name, url }) => setDraft((current) => {
            // A landing page lives in the theme, not among the store's records: its address is the target.
            const landing = resourceId.startsWith(LANDING_PAGE_OPTION);
            return {
              ...current,
              ...(current.label.trim() ? {} : { label: name, labelMode: "resource" as const }),
              ...(landing ? { labelMode: "custom" as const } : {}),
              target: landing ? { type: "internal_path" as const, path: url } : { ...target, resourceId },
            };
          })}
        />
        </LandingPageLinks.Provider>
      ) : null}
      {target.type === "system" ? (
        <SearchableSelect
          value={target.key}
          onValueChange={(key) => setTarget({ type: "system", key: key as SystemKey })}
          ariaLabel={t("link_system")}
          triggerClassName="w-full"
          options={SYSTEM_PAGES.map((key) => ({ value: key, label: t(`system_${key}`) }))}
        />
      ) : null}
      {target.type === "internal_path" ? (
        <Field id="menu-item-path" label={t("link_internal_path")}>
          <Input
            id="menu-item-path"
            placeholder="/search"
            value={target.path}
            onChange={(event) => setTarget({ type: "internal_path", path: event.target.value })}
          />
        </Field>
      ) : null}
      {target.type === "external_url" ? (
        <Field id="menu-item-url" label={t("link_external_url")} error={(urlLeft || tried) && !urlValid ? t("urlInvalid") : undefined}>
          <Input
            id="menu-item-url"
            type="url"
            inputMode="url"
            placeholder="https://example.com"
            value={target.url}
            // A pasted address that repeats "https://" is written once.
            onChange={(event) => setTarget({ type: "external_url", url: event.target.value.replace(/^(?:https?:\/+)+(?=https?:)/i, "") })}
            onBlur={() => {
              setUrlLeft(true);
              setTarget({ type: "external_url", url: normalizeWebAddress(target.url) });
            }}
          />
        </Field>
      ) : null}
      {/* Saved with the dialog's Save: checkboxes (DESIGN F9). */}
      <ChoiceField
        id="menu-item-visible"
        label={t("showInMenu")}
        control={
          <Checkbox
            id="menu-item-visible"
            checked={draft.isEnabled !== false}
            onCheckedChange={(isEnabled) => setDraft((current) => ({ ...current, isEnabled: isEnabled === true }))}
          />
        }
      />
      {target.type !== "label" ? (
        <ChoiceField
          id="menu-item-new-tab"
          label={t("openInNewTab")}
          control={
            <Checkbox
              id="menu-item-new-tab"
              checked={draft.openInNewTab === true}
              onCheckedChange={(openInNewTab) => setDraft((current) => ({ ...current, openInNewTab: openInNewTab === true }))}
            />
          }
        />
      ) : null}
      <DialogFooter>
        <Button type="button" variant="outline" disabled={busy} onClick={onClose}>{t("cancel")}</Button>
        <Button type="submit" loading={busy}>{t(editing ? "save" : "add")}</Button>
      </DialogFooter>
    </form>
  );
}

/** Add or edit one menu item; saves straight into the menu's unpublished draft. */
export function MenuItemDialog({
  menu,
  target,
  open,
  onOpenChange,
  onSaved,
}: {
  menu: NavigationMenuRecord;
  /** The item being edited; null closes the dialog (it stays mounted). */
  target: MenuItemTarget | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The menu's revision that holds the saved item. */
  onSaved: (revision: number) => void;
}) {
  const onClose = () => onOpenChange(false);
  const t = useMessages(onlineStoreMessages);
  // Keep the last item while the dialog animates closed.
  const [shown, setShown] = useState(target);
  const [opened, setOpened] = useState(0);
  const [form, setForm] = useState({ dirty: false, busy: false });
  if (target && target !== shown) {
    setShown(target);
    setOpened((count) => count + 1);
    setForm({ dirty: false, busy: false });
  }
  const { requestClose, discardDialog } = useDirtyDialogClose({ ...form, onClose });
  const itemId = shown?.itemId ?? "new";
  const editing = itemId !== "new";
  const itemQuery = useQuery({
    ...menuItemQuery(menu.id, itemId, menu.revision),
    enabled: editing && target !== null,
    // The menu moved on under the open form: it stays while the item is read again.
    placeholderData: (previous) => previous?.item?.id === itemId ? previous : undefined,
  });
  const record = editing ? itemQuery.data : { item: null, revision: menu.revision };

  return (
    <>
      <Dialog open={open} onOpenChange={(next) => !next && requestClose()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t(editing ? "editMenuItem" : "addMenuItem")}</DialogTitle>
            <DialogDescription>{t("menuItemHelp")}</DialogDescription>
          </DialogHeader>
          {shown && record ? (
            <ItemForm
              key={opened}
              menuId={menu.id}
              target={shown}
              record={record}
              onClose={requestClose}
              onSaved={onSaved}
              onStateChange={setForm}
            />
          ) : itemQuery.isError ? (
            <p role="alert" className="text-body text-destructive">{t("loadFailed")}</p>
          ) : (
            <p className="text-body text-muted-foreground">{t("loading")}</p>
          )}
        </DialogContent>
      </Dialog>
      <ConfirmDialog {...discardDialog} />
    </>
  );
}

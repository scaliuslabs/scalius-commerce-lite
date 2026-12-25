import { useState } from "react";
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { ChevronRight, Plus } from "lucide-react";
import { toast } from "~/lib/toast";
import {
  postApiV1AdminNavigationMenus,
  postApiV1AdminNavigationMenusByMenuIdPublish,
  putApiV1AdminNavigationPlacementsByPlacementId,
} from "@scalius/api-client/sdk";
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
import { SaveBarProvider, useSaveBar } from "~/components/admin/shared/SaveBar";
import { useRecordDraft } from "~/hooks/use-record-draft";
import { apiData } from "~/lib/api";
import type {
  NavigationMenuSummary,
  NavigationPlacementSetting,
} from "~/lib/api-query-options/navigation";
import {
  navigationMenusQueryOptions,
  navigationPlacementsQueryOptions,
} from "~/lib/api-query-options/online-store";
import { useHasPermission } from "~/contexts/PermissionContext";
import { useMessages } from "~/i18n";
import { onlineStoreMessages } from "~/i18n/online-store";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { HeaderMenuNotice, useHeaderMenuReach, type HeaderMenuReach } from "./header-menu-reach";
import { actionErrorText, Field, OnlineStorePage, SectionCard } from "./shared";

/** Storefront slots a menu can fill: the header menu and four footer columns. */
const SLOTS = [
  { surface: "header", slot: "primary", position: 0 },
  { surface: "footer", slot: "column", position: 0 },
  { surface: "footer", slot: "column", position: 1 },
  { surface: "footer", slot: "column", position: 2 },
  { surface: "footer", slot: "column", position: 3 },
] as const;
type Slot = (typeof SLOTS)[number];
const slotKey = (slot: Slot) => `${slot.surface}:${slot.slot}:${slot.position}`;

function findPlacement(placements: NavigationPlacementSetting[], slot: Slot) {
  return placements.find(({ placement }) => (
    placement.surface === slot.surface &&
    placement.slot === slot.slot &&
    placement.position === slot.position
  ));
}

/** The menu saved in a place, or "" for none. */
function menuIn(placements: NavigationPlacementSetting[], slot: Slot): string {
  const placement = findPlacement(placements, slot)?.placement;
  return placement?.isEnabled ? placement.menuId : "";
}

function useSlotLabel() {
  const t = useMessages(onlineStoreMessages);
  return (slot: Slot) => slot.surface === "header"
    ? t("headerMenu")
    : t("footerColumn", { number: slot.position + 1 });
}

/** Where a menu in a slot is drawn, in a menu's row: the header slot says when the theme does not draw it. */
function useSlotPlace() {
  const t = useMessages(onlineStoreMessages);
  const slotLabel = useSlotLabel();
  return (slot: Slot, reach: HeaderMenuReach) => {
    const label = slotLabel(slot);
    if (slot.surface !== "header") return label;
    return reach === "notDrawn" || reach === "crowdedOut" ? t("placeNotDrawn", { place: label })
      : reach === "afterCategories" ? t("placeAfterCategories", { place: label })
        : label;
  };
}

function AddMenuDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useMessages(onlineStoreMessages);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  const create = async () => {
    setSaving(true);
    setError(undefined);
    try {
      const { menu } = await apiData(postApiV1AdminNavigationMenus({ body: { name: name.trim() } }));
      const created = menu as unknown as NavigationMenuSummary;
      // Publish the empty menu so later edits always have a version to return to.
      await apiData(postApiV1AdminNavigationMenusByMenuIdPublish({
        path: { menuId: created.id },
        body: { expectedRevision: created.revision },
      }));
      await queryClient.invalidateQueries({ queryKey: navigationMenusQueryOptions().queryKey });
      toast.success(t("menuCreated"));
      onOpenChange(false);
      setName("");
      void navigate({ to: "/admin/online-store/navigation/$menuId", params: { menuId: created.id } });
    } catch (failure) {
      setError(actionErrorText(failure));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("addMenu")}</DialogTitle>
          <DialogDescription>{t("addMenuHelp")}</DialogDescription>
        </DialogHeader>
        <form
          method="post"
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim() && !saving) void create();
          }}
        >
          <Field id="new-menu-name" label={t("menuName")}>
            <Input
              id="new-menu-name"
              value={name}
              maxLength={100}
              autoFocus
              aria-invalid={Boolean(error)}
              aria-describedby={error ? "new-menu-name-error" : undefined}
              onChange={(event) => {
                setName(event.target.value);
                setError(undefined);
              }}
            />
          </Field>
          {error ? <p id="new-menu-name-error" role="alert" className="text-body text-destructive">{error}</p> : null}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={saving} onClick={() => onOpenChange(false)}>
              {t("cancel")}
            </Button>
            <Button type="submit" loading={saving} disabled={!name.trim()}>
              {t("addMenu")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function MenusCard({ reach }: { reach: HeaderMenuReach }) {
  const t = useMessages(onlineStoreMessages);
  const slotPlace = useSlotPlace();
  const { data: menus } = useSuspenseQuery(navigationMenusQueryOptions());
  const { data: placements } = useSuspenseQuery(navigationPlacementsQueryOptions());
  const locationsByMenu = new Map<string, string[]>();
  for (const slot of SLOTS) {
    const placement = findPlacement(placements, slot)?.placement;
    if (!placement?.isEnabled) continue;
    locationsByMenu.set(placement.menuId, [...(locationsByMenu.get(placement.menuId) ?? []), slotPlace(slot, reach)]);
  }

  return (
    <SectionCard
      title={t("menus")}
      description={menus.items.length === 0 ? t("noMenus") : undefined}
      rows={menus.items.length === 0 ? undefined : (
        <ul>
          {menus.items.map((menu) => {
            const locations = locationsByMenu.get(menu.id) ?? [];
            return (
              <li key={menu.id}>
                <Link
                  to="/admin/online-store/navigation/$menuId"
                  params={{ menuId: menu.id }}
                  className="flex min-h-14 items-center gap-3 border-t border-border px-4 py-3 hover:bg-muted"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block text-body font-medium">{menu.name}</span>
                    <span className="block text-body text-muted-foreground">
                      {[
                        menu.itemCount === 1 ? t("oneItem") : t("itemCount", { count: menu.itemCount }),
                        locations.length ? locations.join(", ") : t("notShown"),
                        menu.revision !== menu.publishedRevision ? t("unpublishedChanges") : null,
                      ].filter(Boolean).join(" · ")}
                    </span>
                  </span>
                  <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    />
  );
}

function LocationsCard({ reach }: { reach: HeaderMenuReach }) {
  const t = useMessages(onlineStoreMessages);
  const canEditTheme = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_THEME_EDIT);
  const slotLabel = useSlotLabel();
  const queryClient = useQueryClient();
  const { data: menus } = useSuspenseQuery(navigationMenusQueryOptions());
  const { data: placements } = useSuspenseQuery(navigationPlacementsQueryOptions());
  const { draft, setDraft, entry } = useRecordDraft(placements, {
    toDraft: (from) => Object.fromEntries(SLOTS.map((slot) => [slotKey(slot), menuIn(from!, slot)])) as Record<string, string>,
    // Each place has its own version: together they only grow.
    revisionOf: (from) => from.reduce((sum, { placement }) => sum + placement.revision, 0),
    latest: () => queryClient.fetchQuery({ ...navigationPlacementsQueryOptions(), staleTime: 0 }),
    send: async (next, from) => {
      try {
        for (const slot of SLOTS) {
          const menuId = next[slotKey(slot)];
          const current = findPlacement(from!, slot)?.placement;
          if (menuId === menuIn(from!, slot)) continue;
          await apiData(putApiV1AdminNavigationPlacementsByPlacementId({
            path: { placementId: current?.id ?? `placement_${slot.surface}_${slot.slot}_${slot.position}` },
            body: {
              expectedRevision: current?.revision ?? 0,
              surface: slot.surface,
              slot: slot.slot,
              position: slot.position,
              menuId: menuId || current!.menuId,
              labelOverride: current?.labelOverride ?? null,
              isEnabled: Boolean(menuId),
            },
          }));
        }
      } finally {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: navigationPlacementsQueryOptions().queryKey }),
          queryClient.invalidateQueries({ queryKey: navigationMenusQueryOptions().queryKey }),
        ]);
      }
    },
    describe: (path) => {
      const slot = SLOTS.find((candidate) => slotKey(candidate) === path);
      return slot && slotLabel(slot);
    },
  });
  useSaveBar({ ...entry, label: t("menuLocations") });
  const choices = menus.items.filter((menu) => menu.publishedRevision != null);
  const menuOptions = [
    { value: "none", label: t("noMenu") },
    ...choices.map((menu) => ({ value: menu.id, label: menu.name })),
  ];

  return (
    <SectionCard title={t("menuLocations")} description={t("menuLocationsHelp")}>
      <div className="grid gap-4 sm:grid-cols-2">
        {SLOTS.map((slot) => {
          const key = slotKey(slot);
          // The live header menu (saved, not a pending choice) and whether the theme draws it.
          const savedMenu = menuIn(placements, slot);
          const headerNote = slot.surface === "header" && savedMenu && draft[key] === savedMenu;
          return (
            <div key={key} className="flex flex-col gap-2">
              <Field id={`menu-location-${key}`} label={slotLabel(slot)}>
                <SearchableSelect
                  id={`menu-location-${key}`}
                  value={draft[key] || "none"}
                  onValueChange={(menuId) => setDraft((current) => ({
                    ...current,
                    [key]: menuId === "none" ? "" : menuId,
                  }))}
                  options={slot.surface === "header" ? [{ value: "none", label: t("noHeaderMenu") }, ...menuOptions.slice(1)] : menuOptions}
                  triggerClassName="w-full"
                />
              </Field>
              {slot.surface === "header" && !draft[key] ? <p className="text-body text-muted-foreground">{t("noHeaderMenuHelp")}</p> : null}
              {headerNote ? <HeaderMenuNotice reach={reach} canSwitch={canEditTheme} /> : null}
            </div>
          );
        })}
      </div>
    </SectionCard>
  );
}

export function NavigationPage() {
  const t = useMessages(onlineStoreMessages);
  const [adding, setAdding] = useState(false);
  const reach = useHeaderMenuReach();
  return (
    <SaveBarProvider savedMessage={t("navigationSaved")}>
      <OnlineStorePage
        title={t("navigationTitle")}
        actions={
          <>
            <Button variant="outline" asChild>
              <Link to="/admin/online-store/navigation/redirects">{t("urlRedirectsLink")}</Link>
            </Button>
            <Button onClick={() => setAdding(true)}>
              <Plus /> {t("addMenu")}
            </Button>
          </>
        }
      >
        <MenusCard reach={reach} />
        <LocationsCard reach={reach} />
      </OnlineStorePage>
      <AddMenuDialog open={adding} onOpenChange={setAdding} />
    </SaveBarProvider>
  );
}

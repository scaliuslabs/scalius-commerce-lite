import { useMediaPermissions } from "../hooks/useMediaPermissions";
import { useEffect, useRef, useState } from "react";
import { FolderInput, RotateCcw, Search, Trash2, Upload } from "lucide-react";
import { Button } from "~/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "~/components/ui/dropdown-menu";
import { Input } from "~/components/ui/input";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { useMessages } from "~/i18n";
import { mediaMessages } from "~/i18n/media";
import { resourceMessages } from "~/i18n/resource";
import type { MediaCapability, MediaFilterOptions, MediaFolder, MediaLibraryView } from "../types";
import { MEDIA_SORTS, type MediaSortKey } from "../route-state";
import { FolderBrowser } from "./FolderBrowser";

interface MediaFilterBarProps {
  capability: MediaCapability;
  filters: MediaFilterOptions;
  view: MediaLibraryView;
  selectedCount: number;
  selectableCount: number;
  /** Page-local availability; selectedCount still includes other pages. */
  canSelectAllShown?: boolean;
  selectionMode: boolean;
  folders: MediaFolder[];
  currentFolderId: string | null | "all";
  isMutating: boolean;
  allowSelection?: boolean;
  allowManagement: boolean;
  onSearch: (value: string) => void;
  onClearFilters?: () => void;
  onFiltersChange: (updates: Partial<MediaFilterOptions>) => void;
  /** Opens the file chooser; omitted where uploads don't apply (Trash). */
  onUploadClick?: () => void;
  onFolderSelect: (id: string | null | "all") => void;
  onFolderCreate: (name: string) => Promise<MediaFolder>;
  onFolderRename: (folder: MediaFolder, name: string) => Promise<void>;
  onFolderDelete: (folder: MediaFolder) => Promise<void>;
  onBeginSelection: () => void;
  onSelectAll: () => void;
  onClearSelection: () => void;
  onCancelSelection?: () => void;
  onMove: (folderId: string | null) => void;
  onLifecycle: (action: "trash" | "restore" | "permanent") => void;
}

const SORT_LABELS: Record<MediaSortKey, "sortNewest" | "sortOldest" | "sortLargest" | "sortSmallest" | "sortNameAsc" | "sortNameDesc"> = {
  newest: "sortNewest",
  oldest: "sortOldest",
  largest: "sortLargest",
  smallest: "sortSmallest",
  "name-asc": "sortNameAsc",
  "name-desc": "sortNameDesc",
};

/** Search, folder, type, sort, Select and Upload in one row; the bulk bar below it while selecting. */
export function MediaFilterBar(props: MediaFilterBarProps) {
  const t = useMessages(mediaMessages);
  const r = useMessages(resourceMessages);
  const searchRef = useRef<HTMLInputElement>(null);
  const selectTriggerRef = useRef<HTMLButtonElement>(null);
  const wasSelectingRef = useRef(props.selectionMode);
  const [search, setSearch] = useState(props.filters.search);
  const sortValue = (Object.entries(MEDIA_SORTS).find(([, value]) => value[0] === props.filters.sortBy && value[1] === props.filters.sortOrder)?.[0] ?? "newest") as MediaSortKey;
  const selecting = props.allowSelection !== false && props.selectionMode;
  const permissions = useMediaPermissions();
  const canAct = props.allowManagement && props.selectedCount > 0;
  const showSelectAll = props.canSelectAllShown ?? (props.selectableCount > 0 && props.selectedCount < props.selectableCount);
  const filtered = Boolean(search.trim()) || (props.capability === "both" && Boolean(props.filters.kind)) || props.currentFolderId !== "all";

  useEffect(() => {
    setSearch(props.filters.search);
  }, [props.filters.search]);

  useEffect(() => {
    if (wasSelectingRef.current && !props.selectionMode) selectTriggerRef.current?.focus();
    wasSelectingRef.current = props.selectionMode;
  }, [props.selectionMode]);

  return (
    <div className="border-b">
      <div className="flex flex-wrap items-center gap-2 p-2">
        <div className="relative min-w-40 flex-1 basis-40 max-sm:basis-full">
          <Search className="pointer-events-none absolute inset-s-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <Input
            ref={searchRef}
            type="search"
            aria-label={t("searchFiles")}
            placeholder={t("searchFiles")}
            value={search}
            // eslint-disable-next-line shadcn/no-restyle -- room for the inline search icon
            className="ps-8"
            onChange={(event) => {
              setSearch(event.target.value);
              props.onSearch(event.target.value);
            }}
          />
        </div>
        <FolderBrowser
          folders={props.folders}
          currentFolderId={props.currentFolderId}
          onFolderSelect={props.onFolderSelect}
          onFolderCreate={props.onFolderCreate}
          onFolderRename={props.onFolderRename}
          onFolderDelete={props.onFolderDelete}
        />
        {props.capability === "both" ? (
          <SearchableSelect
            ariaLabel={t("fileType")}
            triggerClassName="w-32 max-sm:flex-1"
            value={props.filters.kind ?? "all"}
            onValueChange={(value) => props.onFiltersChange({ kind: value === "all" ? undefined : (value as "image" | "video") })}
            options={[{ value: "all", label: t("allTypes") }, { value: "image", label: t("images") }, { value: "video", label: t("videos") }]}
          />
        ) : null}
        <SearchableSelect
          ariaLabel={t("sortBy")}
          triggerClassName="w-32 max-sm:flex-1"
          value={sortValue}
          onValueChange={(value) => {
            const [sortBy, sortOrder] = MEDIA_SORTS[value as MediaSortKey];
            props.onFiltersChange({ sortBy, sortOrder });
          }}
          options={(Object.keys(SORT_LABELS) as MediaSortKey[]).map((key) => ({ value: key, label: t(SORT_LABELS[key]) }))}
        />
        {filtered && props.onClearFilters ? (
          <Button type="button" variant="ghost" onClick={() => {
            setSearch("");
            // Clearing returns to search; Cancel selection returns to Select.
            wasSelectingRef.current = false;
            props.onClearFilters?.();
            searchRef.current?.focus();
          }}>
            {r("clearFilters")}
          </Button>
        ) : null}
        {props.allowSelection !== false && !props.selectionMode ? (
          <Button ref={selectTriggerRef} type="button" variant="outline" onClick={props.onBeginSelection}>
            {t("select")}
          </Button>
        ) : null}
        {props.onUploadClick ? (
          <Button type="button" variant={props.allowManagement ? "default" : "outline"} onClick={props.onUploadClick}>
            <Upload aria-hidden="true" />
            {t("upload")}
          </Button>
        ) : null}
      </div>

      {/* A picker counts the selection once, in its footer beside Add; this row then keeps only Select all and Clear. */}
      {selecting && (props.allowManagement || showSelectAll || props.selectedCount > 0) ? (
        <div
          role="toolbar"
          aria-label={t("bulkActions")}
          aria-busy={props.isMutating || undefined}
          className="flex flex-wrap items-center gap-2 border-t bg-muted px-3 py-1.5"
        >
          {props.allowManagement ? (
            <span className="me-auto text-body font-medium tabular-nums" aria-live="polite" aria-atomic="true">
              {r("selected", { count: props.selectedCount })}
            </span>
          ) : null}
          {showSelectAll ? (
            <Button type="button" variant="ghost" size="sm" onClick={props.onSelectAll}>{t("selectAllShown")}</Button>
          ) : null}
          {props.selectedCount > 0 ? (
            <Button type="button" variant="ghost" size="sm" onClick={props.onClearSelection}>{r("clearSelection")}</Button>
          ) : null}
          {canAct && props.view === "ready" ? (
            <>
              {permissions.folders ? <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button type="button" variant="outline" size="sm" disabled={props.isMutating}>
                    <FolderInput aria-hidden="true" />
                    {t("moveToFolder")}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={() => props.onMove(null)}>{t("unfiled")}</DropdownMenuItem>
                  {props.folders.map((folder) => (
                    <DropdownMenuItem key={folder.id} onSelect={() => props.onMove(folder.id)}>{folder.name}</DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu> : null}
              {permissions.delete ? <Button type="button" variant="outline" size="sm" disabled={props.isMutating} onClick={() => props.onLifecycle("trash")}>
                <Trash2 aria-hidden="true" />
                {r("moveToTrash")}
              </Button> : null}
            </>
          ) : null}
          {canAct && props.view === "trash" ? (
            <>
              {permissions.upload ? <Button type="button" variant="outline" size="sm" disabled={props.isMutating} onClick={() => props.onLifecycle("restore")}>
                <RotateCcw aria-hidden="true" />
                {r("restore")}
              </Button> : null}
              {permissions.delete ? <Button type="button" variant="destructive" size="sm" disabled={props.isMutating} onClick={() => props.onLifecycle("permanent")}>
                {r("deletePermanently")}
              </Button> : null}
            </>
          ) : null}
          {props.onCancelSelection ? (
            <Button type="button" variant="ghost" size="sm" onClick={props.onCancelSelection}>{r("cancel")}</Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

import { InlineError } from "~/components/admin/states/InlineError";
import { useState, type CSSProperties, type ReactNode } from "react";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  pointerWithin,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
} from "@dnd-kit/core";
import { useInfiniteQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Ellipsis, GripVertical } from "lucide-react";
import { getApiV1AdminNavigationMenusByMenuIdItems } from "@scalius/api-client/sdk";
import { cn } from "@scalius/shared/utils";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { apiData } from "~/lib/api";
import type { NavigationMenuItemRow } from "~/lib/api-query-options/navigation";
import type { NavigationMenuRecord } from "~/lib/api-query-options/online-store";
import { queryKeys } from "~/lib/query-keys";
import { useMessages } from "~/i18n";
import { onlineStoreMessages } from "~/i18n/online-store";
import { useDragWords } from "~/components/admin/shared/drag-words";
import { TreeNode } from "~/components/admin/shared/TreeNode";
import type { TreeRowLines } from "~/lib/tree-lines";

/** Menus nest at most three levels deep. */
const MAX_DEPTH = 3;
const NO_LINES: readonly boolean[] = [];

export interface MoveDestination {
  parentId: string | null;
  beforeId?: string;
  afterId?: string;
}

/** What a drop zone does, and the words a screen reader hears over it. */
interface DropData {
  destination: MoveDestination;
  where: "before" | "inside" | "after";
  target: string;
}

interface TreeHandlers {
  onEdit: (itemId: string) => void;
  onDelete: (item: NavigationMenuItemRow) => void;
  onAddChild: (parentId: string) => void;
  onMove: (itemId: string, destination: MoveDestination) => void;
}

const collision: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  return hits.length ? hits : closestCenter(args);
};

/** Drop above, onto (nest) or below a row while another row is dragged. */
function DropZones({ item, active }: { item: NavigationMenuItemRow; active: boolean }) {
  const before = useDroppable({
    id: `before:${item.id}`,
    data: { destination: { parentId: item.parentId, beforeId: item.id }, where: "before", target: item.label } satisfies DropData,
    disabled: !active,
  });
  const inside = useDroppable({
    id: `inside:${item.id}`,
    data: { destination: { parentId: item.id }, where: "inside", target: item.label } satisfies DropData,
    disabled: !active,
  });
  const after = useDroppable({
    id: `after:${item.id}`,
    data: { destination: { parentId: item.parentId, afterId: item.id }, where: "after", target: item.label } satisfies DropData,
    disabled: !active,
  });
  if (!active) return null;
  return (
    <div className="pointer-events-none absolute inset-0 z-10 grid grid-rows-4" aria-hidden>
      <div ref={before.setNodeRef} className={cn(before.isOver && "border-t-2 border-primary")} />
      <div
        ref={inside.setNodeRef}
        className={cn("row-span-2 rounded-lg", inside.isOver && "border-2 border-primary bg-primary/10")}
      />
      <div ref={after.setNodeRef} className={cn(after.isOver && "border-b-2 border-primary")} />
    </div>
  );
}

function MenuRow({
  item,
  targetTitle,
  childCount,
  depth,
  lines,
  expanded,
  dragging,
  previous,
  next,
  parent,
  onToggle,
  handlers,
}: {
  item: NavigationMenuItemRow;
  /** The linked page, product, category or collection's name. */
  targetTitle: string | null;
  childCount: number;
  depth: number;
  /** The lines that tie the row to its parent and its sub-items. */
  lines: TreeRowLines;
  expanded: boolean;
  dragging: string | null;
  previous?: NavigationMenuItemRow;
  next?: NavigationMenuItemRow;
  parent?: NavigationMenuItemRow;
  onToggle: () => void;
  handlers: TreeHandlers;
}) {
  const t = useMessages(onlineStoreMessages);
  const draggable = useDraggable({ id: item.id, data: { item } });
  const isDragging = dragging === item.id;
  const move = (destination: MoveDestination) => handlers.onMove(item.id, destination);
  // Where the link goes: the page's name, a path or address, or the kind of resource.
  const destination = item.targetType === "system"
    ? t(`system_${item.targetValue ?? "home"}` as "system_home")
    : item.targetType === "internal_path" || item.targetType === "external_url"
      ? item.targetValue ?? ""
      : targetTitle ?? t(`link_${item.targetType}` as "link_label");

  return (
    <div className="relative" data-tree-moving={isDragging ? "" : undefined}>
      <div
        // The dragged row follows the pointer (runtime offset as custom properties).
        style={{
          "--drag-x": `${draggable.transform?.x ?? 0}px`,
          "--drag-y": `${draggable.transform?.y ?? 0}px`,
        } as CSSProperties}
        className={cn(
          "flex min-h-12 items-center gap-1 rounded-lg bg-card px-1 hover:bg-muted",
          isDragging && "relative z-20 translate-x-(--drag-x) translate-y-(--drag-y) opacity-80 shadow-popover",
          !item.isEnabled && "text-muted-foreground",
        )}
      >
        <div className="flex shrink-0 items-center self-stretch [--tree-node:2.75rem] [--tree-reach:-0.375rem] sm:pointer-fine:[--tree-node:2.25rem]">
          <TreeNode lines={lines}>
            <Button
              ref={draggable.setNodeRef}
              type="button"
              variant="ghost"
              size="icon"
              className="cursor-grab touch-none"
              aria-label={t("reorderItem", { name: item.label })}
              data-focus-key={`menu-item:${item.id}`}
              {...draggable.attributes}
              {...draggable.listeners}
            >
              <GripVertical />
            </Button>
          </TreeNode>
        </div>
        <button
          type="button"
          onClick={() => handlers.onEdit(item.id)}
          className="min-w-0 flex-1 py-2 text-start"
        >
          <span title={item.label} className="block truncate text-body font-medium">{item.label}</span>
          <span title={destination} className="block truncate text-body text-muted-foreground">
            {item.isEnabled ? destination : `${t("hiddenItem")} · ${destination}`}
          </span>
        </button>
        {childCount > 0 ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t(expanded ? "collapse" : "expand", { name: item.label })}
            aria-expanded={expanded}
            onClick={onToggle}
          >
            {expanded ? <ChevronDown /> : <ChevronRight />}
          </Button>
        ) : null}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="ghost" size="icon" aria-label={t("itemActions", { name: item.label })}>
              <Ellipsis />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => handlers.onEdit(item.id)}>{t("edit")}</DropdownMenuItem>
            <DropdownMenuItem disabled={depth + 1 >= MAX_DEPTH} onSelect={() => handlers.onAddChild(item.id)}>
              {t("addSubItem")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={!previous}
              onSelect={() => previous && move({ parentId: item.parentId, beforeId: previous.id })}
            >
              {t("moveUp")}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={!next}
              onSelect={() => next && move({ parentId: item.parentId, afterId: next.id })}
            >
              {t("moveDown")}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={!previous || depth + 1 >= MAX_DEPTH}
              onSelect={() => previous && move({ parentId: previous.id })}
            >
              {t("nestUnderPrevious")}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={!parent}
              onSelect={() => parent && move({ parentId: parent.parentId, afterId: parent.id })}
            >
              {t("moveOutOfGroup")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={() => handlers.onDelete(item)}>
              {t("delete")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <DropZones item={item} active={Boolean(dragging) && !isDragging} />
    </div>
  );
}

function MenuLevel({
  menu,
  parent,
  depth,
  linesAbove = NO_LINES,
  collapsed,
  dragging,
  onToggle,
  handlers,
  empty,
}: {
  menu: NavigationMenuRecord;
  empty?: ReactNode;
  parent?: NavigationMenuItemRow;
  depth: number;
  /** Which lines of the levels above run on past this one's rows. */
  linesAbove?: readonly boolean[];
  collapsed: Set<string>;
  dragging: string | null;
  onToggle: (itemId: string) => void;
  handlers: TreeHandlers;
}) {
  const t = useMessages(onlineStoreMessages);
  const parentId = parent?.id ?? null;
  const query = useInfiniteQuery({
    queryKey: queryKeys.navigation.menuItems(menu.id, parentId),
    queryFn: ({ pageParam }) => apiData(getApiV1AdminNavigationMenusByMenuIdItems({
      path: { menuId: menu.id },
      query: { parentId: parentId ?? undefined, cursor: pageParam || undefined, limit: 100 },
    })),
    initialPageParam: "",
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const rows = query.data?.pages.flatMap((page) => page.items) ?? [];
  if (query.isSuccess && rows.length === 0) return <>{empty}</>;

  if (query.isError) {
    return (
      <div className="px-2 py-3">
        <InlineError title={t("loadFailed")} error={query.error} onRetry={() => void query.refetch()} />
      </div>
    );
  }

  return (
    <>
      {rows.map(({ item, targetTitle, childCount }, index) => {
        const expanded = !collapsed.has(item.id);
        const nested = expanded && childCount > 0 && depth + 1 < MAX_DEPTH;
        const open = depth > 0 ? [...linesAbove, index < rows.length - 1 || query.hasNextPage] : [];
        return (
          <div key={item.id}>
            <MenuRow
              item={item}
              targetTitle={targetTitle}
              childCount={childCount}
              depth={depth}
              lines={{ open, hasChildren: nested, underParent: true }}
              expanded={expanded}
              dragging={dragging}
              previous={rows[index - 1]?.item}
              next={rows[index + 1]?.item}
              parent={parent}
              onToggle={() => onToggle(item.id)}
              handlers={handlers}
            />
            {nested ? (
              <MenuLevel
                menu={menu}
                parent={item}
                depth={depth + 1}
                linesAbove={open}
                collapsed={collapsed}
                dragging={dragging}
                onToggle={onToggle}
                handlers={handlers}
              />
            ) : null}
          </div>
        );
      })}
      {query.hasNextPage ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          loading={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          {t("loadMore")}
        </Button>
      ) : null}
    </>
  );
}

/** The menu's items as an indented tree: drag to reorder or nest. */
export function MenuTree({
  menu,
  empty,
  ...handlers
}: { menu: NavigationMenuRecord; empty: ReactNode } & TreeHandlers) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [dragging, setDragging] = useState<string | null>(null);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor),
  );
  const accessibility = useDragWords(
    (dragged) => (dragged.data.current?.item as NavigationMenuItemRow | undefined)?.label ?? "",
    (over, words) => {
      const drop = over.data.current as DropData | undefined;
      return drop ? words(drop.where, { target: drop.target }) : null;
    },
  );
  const finish = (event: DragEndEvent) => {
    setDragging(null);
    const destination = (event.over?.data.current as DropData | undefined)?.destination;
    const itemId = String(event.active.id);
    if (!destination || destination.parentId === itemId) return;
    handlers.onMove(itemId, destination);
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collision}
      onDragStart={(event) => setDragging(String(event.active.id))}
      onDragCancel={() => setDragging(null)}
      onDragEnd={finish}
      accessibility={accessibility}
    >
      <div className="-mx-1">
        <MenuLevel
          menu={menu}
          empty={empty}
          depth={0}
          collapsed={collapsed}
          dragging={dragging}
          onToggle={(itemId) => setCollapsed((current) => {
            const next = new Set(current);
            if (next.has(itemId)) next.delete(itemId);
            else next.add(itemId);
            return next;
          })}
          handlers={handlers}
        />
      </div>
    </DndContext>
  );
}

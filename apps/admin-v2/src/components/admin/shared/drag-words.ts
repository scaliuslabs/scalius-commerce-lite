import type { Active, DndContextProps, Over } from "@dnd-kit/core";
import { useMessages } from "~/i18n";
import { dragMessages } from "~/i18n/drag-words";

/** The places a list or tree can name. */
type Words = (key: "position" | "before" | "inside" | "after", vars?: Record<string, string | number>) => string;

/**
 * dnd-kit's `accessibility` in the dashboard's language, by names: its own
 * words are English and read out internal ids ("Draggable item
 * navitem_qzTD… was moved over droppable area after:navitem_4Dbh…"). Every
 * `DndContext` takes it (scripts/check-source-policies.mjs).
 */
export function useDragWords(
  nameOf: (dragged: Active) => string,
  /** Where a drop would put it ("position 2 of 3", "above Shop"); null when it would stay. */
  placeOf: (over: Over, t: Words) => string | null,
): DndContextProps["accessibility"] {
  const t = useMessages(dragMessages);
  const place = (over: Over | null) => (over ? placeOf(over, t) : null);
  return {
    screenReaderInstructions: { draggable: t("help") },
    announcements: {
      onDragStart: ({ active }) => t("pickedUp", { name: nameOf(active) }),
      onDragMove: () => undefined,
      onDragOver: ({ active, over }) => {
        const at = place(over);
        return at === null ? undefined : t("over", { name: nameOf(active), place: at });
      },
      onDragEnd: ({ active, over }) => {
        const at = place(over);
        return at === null ? t("back", { name: nameOf(active) }) : t("dropped", { name: nameOf(active), place: at });
      },
      onDragCancel: ({ active }) => t("back", { name: nameOf(active) }),
    },
  };
}

/** The words of a plain list, whose items are named by id. */
export function useListDragWords(ids: readonly string[], nameOf: (id: string) => string): DndContextProps["accessibility"] {
  return useDragWords(
    (dragged) => nameOf(String(dragged.id)),
    (over, t) => t("position", { position: ids.indexOf(String(over.id)) + 1, count: ids.length }),
  );
}

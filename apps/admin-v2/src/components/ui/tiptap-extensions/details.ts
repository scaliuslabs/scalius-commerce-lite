import { Node } from "@tiptap/core";

/** The line a buyer presses to open the part. */
export const DetailsSummary = Node.create({
  name: "detailsSummary",
  content: "inline*",
  defining: true,
  selectable: false,
  parseHTML: () => [{ tag: "summary" }],
  renderHTML: () => ["summary", 0],
});

/**
 * An open and close part of a text (`<details>`), as a store's import or an
 * agent writes it. While editing it is always open, in a plain box: a closed
 * one would hide words from the person editing them.
 */
export const Details = Node.create({
  name: "details",
  group: "block",
  content: "detailsSummary block+",
  defining: true,
  addAttributes: () => ({
    open: {
      default: false,
      parseHTML: (element) => element.hasAttribute("open"),
      renderHTML: ({ open }) => (open ? { open: "" } : {}),
    },
  }),
  parseHTML: () => [{ tag: "details" }],
  renderHTML: ({ HTMLAttributes }) => ["details", HTMLAttributes, 0],
  addNodeView: () => () => {
    const dom = document.createElement("div");
    dom.className = "rich-details";
    return { dom, contentDOM: dom };
  },
});

import { Extension, type Extensions } from "@tiptap/react";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { sanitizeHtml } from "@scalius/shared/html-sanitize";
import { pastedHtml } from "@scalius/shared/pasted-html";
import { translate } from "~/i18n";
import { richTextMessages } from "~/i18n/rich-text";
import { toast } from "~/lib/toast";
import { StarterKit } from "@tiptap/starter-kit";
import { Placeholder } from "@tiptap/extension-placeholder";
import { TextAlign } from "@tiptap/extension-text-align";
import { Table } from "@tiptap/extension-table";
import { TableRow } from "@tiptap/extension-table/row";
import { TableHeader } from "@tiptap/extension-table/header";
import { TableCell } from "@tiptap/extension-table/cell";
import { ResizableImage } from "../tiptap-extensions/resizable-image";
import { Details, DetailsSummary } from "../tiptap-extensions/details";
import { VideoEmbed } from "../tiptap-extensions/video-embed";

/**
 * Whether a pasted image stays: one on the dashboard's own origin, or the
 * store's media copied from one of the dashboard's editors (ProseMirror marks
 * its own copies with `data-pm-slice`). Anything else is another site's
 * address (a Google Docs image is a link to Google's server) that would break
 * or track buyers, so it is left out and the merchant is told to upload it.
 */
export function keepsPastedImage(src: string, fromEditor: boolean, origin = window.location.origin): boolean {
  if (!src) return false;
  let url: URL;
  try {
    url = new URL(src, origin);
  } catch {
    return false;
  }
  if (url.origin === origin) return true;
  return fromEditor && url.protocol === "https:" && /(?:^|\/)media\//.test(url.pathname);
}

/** Pasted HTML as the editor may parse it: marks and Word lists written out, other sites' images left out. */
function transformPastedHtml(html: string): string {
  const fromEditor = /\sdata-pm-slice=/.test(html);
  const pasted = pastedHtml(html, { keepImage: (src) => keepsPastedImage(src, fromEditor) });
  if (pasted.droppedImages > 0) {
    toast.warning(translate(richTextMessages, "pastedImagesDropped", { count: pasted.droppedImages }));
  }
  // Google Docs writes dir="ltr" on every paragraph; only the other direction says something.
  return sanitizeHtml(pasted.html, fromEditor ? {} : {
    present: { element: (_tag, attributes) => { if (attributes.get("dir") === "ltr") attributes.delete("dir"); } },
  });
}

/**
 * Pasted and dropped HTML is untrusted: ProseMirror parses it with
 * `innerHTML` (in a detached document, where an event-handler attribute still
 * trips the page's CSP), so it goes through the shared sanitizer's allow-list
 * first and the parser never sees a handler, a script or a `javascript:` URL.
 */
const SanitizedPaste = Extension.create({
  name: "sanitizedPaste",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("sanitizedPaste"),
        // Bold, italic and underline a word processor says with styles become marks first.
        props: { transformPastedHTML: transformPastedHtml },
      }),
    ];
  },
});

/** Direction, language and hover title on any block, as an import writes them for an Arabic or Urdu paragraph. */
const BlockAttributes = Extension.create({
  name: "blockAttributes",
  addGlobalAttributes: () => [{
    types: ["paragraph", "heading", "blockquote", "bulletList", "orderedList", "listItem", "table", "tableRow", "tableHeader", "tableCell", "details", "detailsSummary"],
    attributes: Object.fromEntries(["dir", "lang", "title"].map((name) => [name, { default: null }])),
  }],
});

/**
 * Every part a stored text may have must be here, or editing any of it drops
 * that part: the toolbar offers fewer (headings 1 to 3), the editor keeps
 * them all. What is still missing, `losesFormatting` notices before an edit.
 */
export function createTiptapExtensions(placeholder: string): Extensions {
  return [
    SanitizedPaste,
    BlockAttributes,
    StarterKit.configure({
      link: {
        openOnClick: false,
        HTMLAttributes: {
          class: "text-primary underline",
        },
      },
      bulletList: {
        HTMLAttributes: {
          class: "list-disc ps-5",
        },
      },
      orderedList: {
        HTMLAttributes: {
          class: "list-decimal ps-5",
        },
      },
    }),
    Details,
    DetailsSummary,
    ResizableImage,
    VideoEmbed,
    Placeholder.configure({
      placeholder,
    }),
    TextAlign.configure({
      types: ["heading", "paragraph"],
    }),
    Table.configure({
      resizable: true,
    }),
    TableRow,
    TableHeader,
    TableCell,
  ];
}

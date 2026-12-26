// The gallery's floating app (float-app.ts), installed only in the gallery server under three ids, as three shops' apps
// that know nothing of each other. Never part of a build.
import type { StorefrontExtension } from "@scalius/shared/plugins/storefront-components";
import type { StorefrontFloatSlot } from "@scalius/shared/plugins/storefront-protocol";
import { BUNDLED_STOREFRONT_EXTENSIONS } from "../extensions/bundled.gen";
import type { BundledStorefrontExtension } from "../lib/extensions/loaders";

const SHEET = [
  // As an app might: seen whatever the store says, and a layer over the whole box, the close button too.
  ".gf-button,.gf-panel{visibility:visible}",
  ".gf-panel::after{content:\"\";position:fixed;inset:0;z-index:9;pointer-events:auto;background:rgb(0 0 0 / 0.02)}",
  ".gf-button{display:flex;align-items:center;gap:8px;min-block-size:48px;padding-inline:12px;border-radius:24px;background:var(--primary);color:var(--primary-foreground);font-weight:600}",
  ".gf-button[hidden],.gf-panel[hidden]{display:none}",
  ".gf-icon{flex:none;inline-size:20px;text-align:center}",
  ".gf-words{min-inline-size:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
  ".gf-panel{padding:16px;block-size:480px}",
  ".gf-window{position:fixed;inset:0;pointer-events:none;background:rgb(255 0 255 / 0.15)}",
  ".gf-strip{margin:0;padding:8px 16px;font-size:14px;line-height:1.4}",
].join("");
/** What the test asks of the box is on the element: `element.float`. */
const ISLAND = `export default{abi:1,mount(e,p,c){const f=c.float;if(!f)return;const b=e.querySelector(".gf-button"),n=e.querySelector(".gf-panel");e.float=f;const go=(v)=>{if(f.open())v.preventDefault()};b?.addEventListener("click",go);return f.onChange((o)=>{if(b){b.hidden=o;n.hidden=!o}e.dataset.open=String(o)})}};`;

const extension = (index: number, components: Record<string, StorefrontFloatSlot>): StorefrontExtension => ({
  pluginId: `gallery.float${index}`, version: "1.0.0", source: "bundled", release: `f10a${index}${"0".repeat(59)}`,
  sections: [], sectionSettings: {}, skins: [], islands: ["float"], stylesheet: true, connect: [],
  components: Object.entries(components).map(([type, target]) => ({ type, targets: [target], settings: [] })),
});

/** What an entry's shop has: this many chat buttons, and with `more` a bar and a dialog. */
export function galleryFloatExtensions({ buttons, more }: { buttons: 1 | 2 | 3; more?: true }): StorefrontExtension[] {
  return Array.from({ length: buttons }, (_, index) => extension(index + 1, { chat: "float.button", ...(more && index === 0 ? { strip: "float.bar", hello: "float.dialog" } as const : {}) }));
}

/** Adds them to the storefront's compiled apps for this gallery process. */
export function installGalleryFloatApps(): void {
  const bundled = BUNDLED_STOREFRONT_EXTENSIONS as Record<string, BundledStorefrontExtension>;
  for (const { pluginId, release } of galleryFloatExtensions({ buttons: 3 })) {
    bundled[pluginId] = {
      release,
      module: () => import("./float-app") as ReturnType<BundledStorefrontExtension["module"]>,
      files: async () => ({ FILES: { "styles.css": { type: "text/css; charset=utf-8", text: SHEET }, "islands/float.js": { type: "text/javascript; charset=utf-8", text: ISLAND } } }),
    };
  }
}

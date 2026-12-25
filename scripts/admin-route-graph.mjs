// The dashboard's screens in its built chunks: which files a route renders from and what they import.

/** The screens merchants live in: they must never pay for another screen's tools. */
export const HOT_ROUTES = [
  "admin/index.tsx",
  "admin/orders/_list/index.tsx",
  "admin/orders/$orderId/index.tsx",
  "admin/products/index.tsx",
  "admin/products/$productId/edit.tsx",
  "admin/inventory/index.tsx",
  "admin/customers/index.tsx",
];

/**
 * Libraries that load on demand, never as part of a route's first render
 * (module path patterns). `allow`: routes (a list or a pattern) whose own job needs it first
 * (the scanner's QR engine). `only`: forbidden on these routes alone (drag and
 * drop belongs to reordering screens). The plan never packs them with other code, so a screen loads one only by asking.
 */
export const LAZY_ONLY_MODULES = [
  { name: "Tiptap / ProseMirror", pattern: /node_modules\/(?:@tiptap|prosemirror-)/ },
  { name: "html5-qrcode", pattern: /node_modules\/html5-qrcode\//, allow: ["scanner.tsx"] },
  { name: "html2pdf", pattern: /node_modules\/html2pdf/ },
  { name: "@dnd-kit", pattern: /node_modules\/@dnd-kit\//, only: HOT_ROUTES },
  // The phone rules (~/lib/admin-phone). Only screens that open on a phone field or on every country's name check a number
  // at once; one that shows or dials a stored number does not, and a dialog brings them when it opens.
  { name: "libphonenumber-js metadata", pattern: /node_modules\/libphonenumber-js\/.*metadata/, allow: /^admin\/(?:customers|orders)\/(?:new|\$\w+\/edit)\.tsx$|^admin\/settings\/markets(?:_\.\$marketId)?\.tsx$|^admin\/welcome\.tsx$/ },
  { name: "store settings editing copy", pattern: /\/i18n\/settings-store-fields\.ts$/, only: ["admin/settings/store.tsx"] },
  { name: "invoice printing copy", pattern: /\/i18n\/order-invoice\.ts$/, only: HOT_ROUTES },
  { name: "order address editing copy", pattern: /\/i18n\/order-address-edit\.ts$/, only: ["admin/orders/$orderId/index.tsx"] },
  { name: "shell dialog copy", pattern: /\/i18n\/shell-dialogs\.ts$/ },
  { name: "product attribute picker copy", pattern: /\/i18n\/product-attributes\.ts$/, only: ["admin/products/new.tsx", "admin/products/$productId/edit.tsx"] },
  { name: "extra product sections copy", pattern: /\/i18n\/product-sections\.ts$/, only: ["admin/products/new.tsx", "admin/products/$productId/edit.tsx"] },
  { name: "custom data editor", pattern: /\/custom-fields\/CustomFieldsCard\.tsx$/ },
  { name: "gift card product editor copy", pattern: /\/i18n\/gift-card-product\.ts$/, only: ["admin/products/new.tsx", "admin/products/$productId/edit.tsx"] },
  { name: "gift card order dialogs", pattern: /\/i18n\/gift-card-orders\.ts$|\/orderview\/GiftCardLinesCard\.tsx$/, only: ["admin/orders/$orderId/index.tsx"] },
  // Form validation. Only screens that open on a form (or draw what an app sent) check anything at
  // once; a list, a card or a dialog's form does not (a shared module that mixes a schema into
  // plain values brings it back).
  { name: "zod", pattern: /node_modules\/zod\//, allow: /^admin\/(?:articles|brands|categories|collections|customers|orders|pages|products)\/(?:new|\$\w+\/edit)\.tsx$|^admin\/online-store\/theme(?:_\.editor)?\.tsx$|^admin\/apps\/\$pluginId_\.pages\.\$pageId\.tsx$/ },
  // Every settings screen's queries in one module: naming an app's payment method once brought it to order lists and reports.
  { name: "the settings screens' queries", pattern: /\/lib\/api-query-options\/settings-screens\.ts$/, allow: /^admin\/(?:settings\/|welcome\.tsx$)/ },
  // Turning an app or a feature on (its access, words and settings form): one consent dialog brought 20 KiB of it to Shipping.
  { name: "app installation screens", pattern: /\/components\/admin\/apps\/(?:AppFeatures|AppAccess)\.tsx$/, allow: /^admin\/(?:apps\/\$pluginId|welcome\.tsx$)/ },
  // Words for every operation an agent may ask to run: the approval screen's alone.
  { name: "agent approval vocabulary", pattern: /\/packages\/shared\/src\/agent-approval(?:-[a-z]+)?\.ts$|\/agent-access\/approval-describe\.ts$/, allow: ["admin/settings/agent-access.approve.$approvalId.tsx"] },
  // Handles typed as names download the scripts' spelling tables when a name needs them
  // (~/lib/handle-spelling). Allowed only where the screen turns typed names into keys
  // synchronously: the order form's own sales channel name, the custom data definitions'
  // keys, and the import page's product mapping (the page is the import tool).
  { name: "handle spelling tables", pattern: /\/packages\/shared\/src\/handle\.ts$/, allow: ["admin/orders/new.tsx", "admin/orders/$orderId/edit.tsx", "admin/settings/custom-data.tsx", "admin/settings/import-export.tsx"] },
  { name: "search fold data", pattern: /\/packages\/shared\/src\/search-fold-data\.ts$/ },
  { name: "pasted HTML conversion", pattern: /\/packages\/shared\/src\/pasted-html\.ts$/ },
  // Menus load after the order page behind a stand-in button (components/ui/lazy-menu.tsx).
  { name: "Radix menu", pattern: /node_modules\/@radix-ui\/react-menu\//, only: ["admin/orders/$orderId/index.tsx"] },
  // An order's disputes and failed or waiting payment updates load only for an order that has one.
  { name: "order payment notices", pattern: /\/orderview\/(?:DisputesSection|RecordDisputeDialog|PaymentIssues)\.tsx$|\/i18n\/order-(?:disputes|payment-issues)\.ts$/ },
];

/** Whether a lazy-only rule holds on this route ("": the shell). */
export function lazyOnlyOn(rule, routeFile) {
  if (rule.only) return rule.only.includes(routeFile) || routeFile === "";
  return !(rule.allow instanceof RegExp ? rule.allow.test(routeFile) : rule.allow?.includes(routeFile));
}

// ── Route tree ─────────────────────────────────────────────────────────────

/** Route file (relative to src/routes, with .tsx) → its parent's route file, or null at the root. */
export function parseRouteTree(source) {
  const fileByImport = new Map();
  for (const match of source.matchAll(/import \{ Route as (\w+)Import \} from '\.\/routes\/([^']+)'/g)) {
    fileByImport.set(match[1], `${match[2]}.tsx`);
  }
  const parentByFile = new Map();
  for (const file of fileByImport.values()) parentByFile.set(file, null);
  for (const match of source.matchAll(/const (\w+) =\s*(\w+)Import\.update\(\{[\s\S]*?getParentRoute: \(\) => (\w+),/g)) {
    const file = fileByImport.get(match[2]);
    const parentFile = fileByImport.get(match[3]);
    if (file) parentByFile.set(file, parentFile && parentFile !== "__root.tsx" ? parentFile : null);
  }
  return parentByFile;
}

export function routeAncestry(routeFile, parentByFile) {
  const chain = [];
  for (let file = routeFile; file; file = parentByFile.get(file) ?? null) chain.unshift(file);
  return chain;
}

// ── Bundle graph ───────────────────────────────────────────────────────────

/**
 * `chunks`: [{ fileName, isEntry, imports, moduleIds }]. Returns the chunk
 * file names that carry each route file's lazy page component and loader
 * (both load before the page renders).
 */
export function renderChunksByRoute(chunks, routesDir) {
  const byRoute = new Map();
  const prefix = `${routesDir.split("\\").join("/")}/`;
  for (const chunk of chunks) {
    for (const id of chunk.moduleIds) {
      const normalized = id.split("\\").join("/");
      const split = normalized.match(/\?tsr-split=(?:component|loader)$/);
      if (!split || !normalized.startsWith(prefix)) continue;
      const routeFile = normalized.slice(prefix.length, -split[0].length);
      const list = byRoute.get(routeFile) ?? [];
      list.push(chunk.fileName);
      byRoute.set(routeFile, list);
    }
  }
  return byRoute;
}

/** The chunks plus everything they import statically. */
export function staticClosure(fileNames, chunkByName) {
  const seen = new Set();
  const pending = [...fileNames];
  while (pending.length > 0) {
    const name = pending.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    for (const imported of chunkByName.get(name)?.imports ?? []) pending.push(imported);
  }
  return seen;
}

import { plugin as shadcn } from "@shadcn/lint";
import tseslint from "typescript-eslint";
import { ignores } from "../../eslint.config.js";

/**
 * Dashboard design-system lint. The rules and every approved exception are
 * explained in DESIGN.md; keep the two in step. Oxlint runs every other rule.
 */

// String literals that end up as classes: className props, class helpers and
// `…ClassName` constants.
const CLASS_SITES =
  ":matches(JSXAttribute[name.name=/[cC]lassName$/], CallExpression[callee.name=/^(cn|cva|clsx|cx)$/], VariableDeclarator[id.name=/[cC]lass(Name|es)?$/])";
const variant = "(?:[\\w\\-\\[\\]=&>:.*/]+:)*";
const classRule = (pattern, message) => [
  { selector: `${CLASS_SITES} Literal[value=/${pattern}/]`, message },
  { selector: `${CLASS_SITES} TemplateElement[value.raw=/${pattern}/]`, message },
];

// One reader for every typed number (F4): only it knows that "12,50" is 12.5 in Germany and 1250 nowhere.
const numberReaderRules = [
  {
    // A comma in the pattern, not one of a count such as {1,8}.
    selector: "CallExpression[callee.property.name=/^replace(All)?$/][arguments.1.value='']:matches([arguments.0.value=','], [arguments.0.regex.pattern=/^(?!.*[{][0-9]*,).*,/])",
    message: "Removing commas reads 12,50 as 1250: use NumberInput, MoneyInput or NumberTextInput, or parseLocaleNumber for text (DESIGN.md F4).",
  },
];
const numberFieldRules = [
  {
    selector: ":matches(JSXAttribute[name.name='type'] > Literal[value='number'], JSXAttribute[name.name='inputMode'] > Literal[value='decimal'])",
    message: "A typed number has one reader: use NumberInput, NumberTextInput, MoneyInput or PercentInput (DESIGN.md F4).",
  },
];

// A part that loads later (lib/lazy.tsx): React's own lazy keeps a file that did not come missing for ever, and takes the page with it.
// The router's lazyRouteComponent stays: it is for a page, and for what a page's loader has ready before it is drawn (Home's
// three). Without its file nothing was drawn yet: the router loads the page anew once, then shows the page's own error.
const lazyRules = [
  {
    selector: "ImportDeclaration[source.value='react'] > ImportSpecifier[imported.name='lazy'], ExportNamedDeclaration[source.value='react'] > ExportSpecifier[local.name='lazy'], MemberExpression[property.name='lazy'], ObjectPattern > Property[key.name='lazy']",
    message: "Use lazy from ~/lib/lazy: with React's, a file that did not load takes the whole page.",
  },
];

const designRules = [
  ...lazyRules,
  ...numberReaderRules,
  ...numberFieldRules,
  ...classRule(`(^|\\s)container(\\s|$)`, "Use explicit w-full max-w-* sizing instead of container; dashboard widths have one authority."),
  {
    selector: ":matches(Identifier, JSXIdentifier)[name='NativeSelect']",
    message: "NativeSelect was removed: use SearchableSelect.",
  },
  {
    // A block in a paragraph is no HTML: the browser splits the paragraph, and React reports it on every load.
    selector: "JSXElement[openingElement.name.name='p'] JSXOpeningElement[name.name=/^(Skeleton|Card|div|ul|ol|table)$/]",
    message: "A <p> holds words only: put a placeholder or another block in a <div>.",
  },
  ...classRule(`(^|\\s)${variant}text-(xs|sm|base|lg|xl|[2-9]xl)(\\s|$)`, "Use the type scale: text-caption, text-body, text-body-lg or text-heading-sm/md/lg/xl (DESIGN.md)."),
  ...classRule(`(^|\\s)${variant}font-(bold|extrabold|black)(\\s|$)`, "Never bold: headings are font-semibold, inline emphasis font-medium."),
  ...classRule(`(^|\\s)${variant}tracking-`, "Never change the font's tracking."),
  ...classRule(`(^|\\s)${variant}uppercase(\\s|$)`, "Sentence case: never uppercase text."),
  ...classRule(`(^|\\s)${variant}transition(-colors|-all)?(\\s|$)`, "Hover colour changes are instant: animate only transform, opacity or size (transition-transform, transition-opacity, transition-[height])."),
  ...classRule(`(^|\\s)dark:`, "No dark: overrides; colour tokens already switch with the theme."),
  // Anywhere in the file, not only in a className: a shade drawn from a shared constant is still a shade.
  ...["Literal[value=/PATTERN/]", "TemplateElement[value.raw=/PATTERN/]"].map((selector) => ({
    selector: selector.replace("PATTERN", "(^|[\\s:])(from|via|to|shadow|inset-shadow|drop-shadow)-([a-z]+-)*foreground\\b"),
    message: "A text colour is light in dark mode, so as a shade it glows: use the shade token, or a shadow token (DESIGN.md K6).",
  })),
  ...classRule(`^(?=.*(^|\\s)border(\\s|$))(?=.*(^|\\s)shadow-(?!none)).*$`, "Never a border and a drop shadow together: use a shadow token (it carries its own ring edge) or a ring."),
  ...classRule(`^(?=.*(^|\\s)${variant}sticky(\\s|$))(?!.*(^|\\s)${variant}border(-[trblxy])?(\\s|$)).*$`, "Sticky bars need a border separating them from the content."),
  {
    selector: "JSXElement[openingElement.name.name=/^(PageHeader|OnlineStorePage)$/] ~ JSXElement[openingElement.name.name='p']",
    message: "A page's sentence is its header's `meta`, so it stands at the same height on every page; anything else belongs in a card (K5).",
  },
  {
    selector: "MemberExpression[object.name='navigator'][property.name='clipboard']",
    message: "Copy with copyText (lib/copy-text.ts): it also works without https, and it rejects when nothing was copied, so the button can say so.",
  },
  {
    selector: "JSXAttribute[name.name='triggerClassName'] Literal[value=/(^|\\s)(min-)?h-/]",
    message: "triggerClassName sizes the select's frame, not its control, which then hangs out of it: set a width only, the height is the control's own.",
  },
  {
    selector: "JSXOpeningElement[name.name=/^(Checkbox|RadioGroupItem)$/] > JSXAttribute[name.name='className'] Literal[value=/(^|\\s)-?m[tblrxyse]?-/]",
    message: "A margin on a tick box undoes its touch area's: beside words of several lines use firstLine (DESIGN.md C6).",
  },
  // C6: a 44px target turns compact only with a mouse or trackpad, never by width alone (a touch tablet is wide).
  ...classRule(
    `^(?=.*(^|\\s)(min-)?(h|size|w|min-w)-11(\\s|$))(?!.*pointer-coarse:)(?=.*(^|\\s)(sm|md|lg|xl|2xl|nav):(min-)?(h|size|w|min-w)-[0-9.]+(\\s|$)).*$`,
    "A 44px touch target stays 44px on touch screens: write the compact size as sm:pointer-fine:h-9 (any breakpoint), not sm:h-9 (DESIGN.md C6).",
  ),
  {
    selector: ":matches(LogicalExpression[operator='&&'], ConditionalExpression) > JSXElement[openingElement.name.name=/^(Dialog|AlertDialog|Sheet)$/]",
    message: "Never conditionally render dialogs; keep them mounted and control them with `open`.",
  },
  {
    selector: "JSXElement[openingElement.name.name='Card'] JSXElement[openingElement.name.name='Card']",
    message: "Never stack a Card inside a Card; use sections, dividers or a Table inside one card.",
  },
  // A typed date or time is the store's (DESIGN.md Type), never the laptop's.
  {
    selector: "Literal[value='datetime-local'], JSXAttribute[name.name='type'] Literal[value='date']",
    message: "Use DateInput, DateTimeInput or StoreInstantInput: a browser's own date field follows the laptop's clock.",
  },
  {
    selector: "MemberExpression[property.name=/^(getTimezoneOffset|getHours|getMinutes|setHours)$/], NewExpression[callee.name='Date'] > TemplateLiteral > TemplateElement[tail=true][value.raw=/T\\d\\d:\\d\\d(:\\d\\d)?$/]",
    message: "This reads the laptop's clock: use storeWallTime, storeInstant or storeDayEnd (lib/store-wall-time.ts).",
  },
  {
    selector: "JSXOpeningElement[name.name='select']",
    message: "Use SearchableSelect for fixed choices and options from data (DESIGN.md).",
  },
];

// Screens use Field, FieldSet and ChoiceField from components/ui/field (F1).
const fieldRules = [
  {
    selector: ":matches(FunctionDeclaration[id.name=/Field$/], VariableDeclarator[id.name=/Field$/]):has(JSXOpeningElement[name.name='Label']):has(JSXOpeningElement[name.name=/^(Input|Textarea|SearchableSelect|NumberInput|MoneyInput|PercentInput|CostInput|DateInput)$/])",
    message: "A local field copy: use Field, FieldSet or ChoiceField from components/ui/field (DESIGN.md F1).",
  },
  {
    // A Label right inside an element whose className (one of its first four attributes) uses space-y.
    selector: `:matches(${[0, 1, 2, 3].map((index) => `JSXElement[openingElement.attributes.${index}.value.value=/(^|\\s)space-y-/]`).join(", ")}) > JSXElement[openingElement.name.name='Label']`,
    message: "A label stacked with space-y: use Field from components/ui/field (DESIGN.md F1, S2).",
  },
  {
    selector: "JSXElement[openingElement.name.name='Label'] ~ JSXElement[openingElement.name.name=/^(Input|Textarea|SearchableSelect|NumberInput|MoneyInput|PercentInput|CostInput|DateInput)$/]",
    message: "A bare Label beside a control: use Field from components/ui/field (DESIGN.md F1).",
  },
];

// Icon-only buttons are named (C7): an icon size needs aria-label (or asChild with a named child).
const buttonRules = [
  {
    selector: "JSXElement[openingElement.name.name='Button'] > JSXExpressionContainer > ConditionalExpression JSXOpeningElement[name.name=/^(Loader2|LoaderCircle)$/]",
    message: "A spinner of its own: use <Button loading>, which keeps the width and the focus.",
  },
  {
    selector: "JSXOpeningElement[name.name='Button']:has(JSXAttribute[name.name='size'] > Literal[value=/^icon/]):not(:has(JSXAttribute[name.name=/^(aria-label|aria-labelledby|asChild)$/]))",
    message: "An icon-only Button needs an aria-label naming its action (DESIGN.md C7).",
  },
];

// All dashboard choices use the viewport-aware SearchableSelect; screens toast
// through ~/lib/toast, so sonner loads after a page's first render.
const restrictedImports = (extraPaths = [], extraPatterns = []) => ({
  "no-restricted-imports": [
    "error",
    {
      paths: [{ name: "@radix-ui/react-select", message: "Use SearchableSelect from components/ui." }, ...extraPaths],
      patterns: [
        {
          group: ["**/components/ui/select", "~/components/ui/select", "@/components/ui/select", "./select", "**/native-select", "**/native-select.*", "**/components/ui/select.*"],
          message: "Legacy selects were removed: use SearchableSelect.",
        },
        ...extraPatterns,
      ],
    },
  ],
});

// Polish bar T1: every list of records is the index-table kit. The raw table
// is the kit's and the line table's (DESIGN.md T16), plus the grids on this allowlist.
const TABLE_OWNERS = [
  "src/components/ui/**",
  "src/components/admin/data-table/**",
  "src/components/admin/analytics/ReportTable.tsx",
  "src/components/admin/apps/ui/PluginUiRenderer.tsx",
  "src/components/admin/attributes-manager/components/AttributeValueEditor.tsx",
  "src/components/admin/product-list/ProductBulkEditor.tsx",
  "src/components/admin/shared/LineTable.tsx",
];
const rawTable = {
  group: ["**/components/ui/table", "~/components/ui/table", "@/components/ui/table", "**/ui/table"],
  message: "Lists of records use the index-table kit (components/admin/data-table, DESIGN.md Tables, T1).",
};
const sonnerToast = { name: "sonner", importNames: ["toast"], message: "Import toast from ~/lib/toast: sonner loads after a page's first render." };

// An order or a checkout keeps its own currency: its screens format with the currency that came
// with the amount (`fmtIn(amount, currencyCode)`, `useOrderMoney(order)`), never with the store's.
const ORDER_SCREENS = ["src/components/admin/orderview/**/*.{ts,tsx}", "src/components/admin/order-list/**/*.{ts,tsx}"];
const storeMoney = {
  group: ["**/hooks/use-currency"],
  importNames: ["useCurrency"],
  message: "An order's amounts are in its own currency: use ~/hooks/use-order-currency.",
};

const designSystem = (level) => ({
  "shadcn/no-restyle": [
    level,
    {
      allow: ["layout"],
      contracts: [
        // Titles may pick a step of the type scale.
        { pattern: "^(CardTitle|DialogTitle|SheetTitle|AlertDialogTitle)$", allow: ["layout", "typography"] },
        // Containers whose padding and gap belong to the page.
        {
          pattern: "^(Card|CardContent|CardHeader|CardFooter|DialogContent|SheetContent|PopoverContent|TableCell|TableHead|TabsContent)$",
          allow: ["layout", "spacing"],
        },
      ],
    },
  ],
  "shadcn/no-raw-colors": level,
  // Layout values (widths, offsets, grid templates, icon alignment margins) and
  // property-specific transitions may be arbitrary.
  "shadcn/no-arbitrary-values": [level, { allow: ["layout", "transition-[*]"] }],
  // Runtime values (merchant colours, image widths, progress) only as custom properties.
  "shadcn/no-inline-styles": [level, { allow: ["--*"] }],
  // Classes owned by the rich-content stylesheet rather than by Tailwind.
  "shadcn/no-unknown-classes": [level, { allow: ["rich-content", "ProseMirror"] }],
  "shadcn/require-static-classes": level,
  "no-restricted-syntax": [level, ...designRules],
});

export default [
  { ignores },
  {
    files: ["src/**/*.{ts,tsx}"],
    languageOptions: { parser: tseslint.parser },
    // Oxlint owns every generic rule, the React hook rules included (.oxlintrc.json). These
    // names stay registered, with no rule on, so their disable comments still resolve.
    plugins: { "@typescript-eslint": tseslint.plugin, "react-hooks": { rules: { "exhaustive-deps": { create: () => ({}) } } } },
    linterOptions: { reportUnusedDisableDirectives: "off" },
  },
  {
    files: ["src/**/*.tsx"],
    ignores: ["src/**/*.test.tsx"],
    plugins: { shadcn },
    settings: {
      shadcn: {
        ui: ["~/components/ui", "@/components/ui"],
        note: "See apps/admin-v2/DESIGN.md.",
      },
    },
    // Feature screens warn until the post-integration sweep; then switch to "error".
    rules: designSystem("error"),
  },
  {
    files: ["src/components/ui/**/*.tsx"],
    ignores: ["src/**/*.test.tsx"],
    rules: designSystem("error"),
  },
  {
    // One Field family (DESIGN.md F1): screens never hand-build a label stack.
    files: ["src/**/*.tsx"],
    ignores: ["src/**/*.test.tsx", "src/components/ui/**"],
    rules: {
      "no-restricted-syntax": ["error", ...designRules, ...fieldRules, ...buttonRules],
    },
  },
  {
    files: ["src/**/*.ts"],
    ignores: ["src/**/*.test.ts"],
    rules: { "no-restricted-syntax": ["error", ...lazyRules, ...numberReaderRules] },
  },
  {
    files: ["src/**/*.{ts,tsx}"],
    rules: restrictedImports(),
  },
  {
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["src/**/*.test.{ts,tsx}", "src/lib/toast.ts"],
    rules: restrictedImports([sonnerToast]),
  },
  {
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["src/**/*.test.{ts,tsx}", "src/lib/toast.ts", ...TABLE_OWNERS],
    rules: restrictedImports([sonnerToast], [rawTable]),
  },
  {
    files: ORDER_SCREENS,
    ignores: ["src/**/*.test.{ts,tsx}"],
    rules: restrictedImports([sonnerToast], [rawTable, storeMoney]),
  },
];

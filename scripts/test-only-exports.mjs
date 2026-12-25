#!/usr/bin/env node
/**
 * Fails on an exported value of the API, core, database or shared packages that no shipped code uses: only tests do,
 * or nobody. Knip (`pnpm check:dead-code` runs both) cannot see these: it counts a test as a user, and an `export *`
 * barrel as one too. Uses are counted by name over the whole repository, so a name used anywhere counts as used.
 *
 * What stands on purpose is in KEPT with its reason. A kept name that is used now, or gone, fails too: the list only shrinks.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const KEPT = {
  "A gate or a generator is built on it": [
    "ANALYTICS_ENUM_VALUES", "APPROVAL_RECORD_READERS", "CACHE_DEP_UNREAD_KINDS", "FROM_JOBS", "IMPLICIT", "MACHINES", "NOT_MACHINES", "RTL_PSEUDO_LOCALE",
    "SPOKEN", "STABLE_APP_OPERATION_NAME", "STOREFRONT_THEME_SAVE_REFUSALS", "assertAgentOperationManifestLoaderFresh", "assertCliMediaVariantsFresh",
    "assertOpenApiContractModuleFresh", "assertRoutePermissionsFresh", "betaPortsSeal", "buyerChromeCssProblem", "contractComparator",
    "eventRepresentationAppOwnedPaths", "generateAgentOperationManifestSource", "inertChromeHtml", "isCapabilityScope", "isProtectedDataScope",
    "machineFaults", "manifestSeal", "privatePageAnatomy", "privatePageRouteLines", "privateTokenTypeLines", "protocolSeal", "refusalCensus",
    "routeHandlerCommands", "sdkSharedPublicDeclarations", "sealSdkSnapshot", "sealedSchemaRoots", "snapshotFingerprint",
    "storefrontThemeDocumentJsonSchema", "unacknowledgedBreaks", "unprojectableKeywords", "unusedConstantGrowth",
  ],
  "Its table is read by hand-written SQL": ["analyticsOrderFacts", "analyticsSalesBuckets", "analyticsSealedDays", "cacheGeneration", "eventDemand", "promotionRedemptionReleases"],
  "In the SDK's published types": ["STOREFRONT_EMBED_TAG", "STOREFRONT_PACKAGE_DIR", "storefrontPublicFile"],
  "Released migrations are checked against it": ["buildD1RemoteMigrationQuery", "listPendingD1Migrations", "searchIndexPostgresRefreshStatements", "searchTextStaleTriggers"],
  "The other side's half of a signature, to test ours against": ["mintIdentityHandoffToken", "signFrontProxyRequest"],
  "A short way for tests to reach what ships under another name: move the test to the real road, then remove it": [
    "AGENT_PROMPT_MAX_BYTES", "DEFAULT_EMI_SETTINGS", "ORDER_LINE_MESSAGE_CIPHERTEXT_MAX", "PLATFORM_CONFIG_PUBLIC_PATH", "PLUGIN_BULK_ACTION_MAX_IDS",
    "PLUGIN_UPLOAD_LIFETIME_SECONDS", "PRODUCT_FEED_ROW_PREVIEW_MAX_OUTCOMES", "STALE_INCOMPLETE_ORDER_SWEEP_LIMIT", "THEME_DOCUMENT_MAX_BYTES",
    "applyInventoryForStatusChange", "attributeFacetValueKey", "buildCheckoutAttemptIdentity", "buildInventoryOperationRequestHash", "calculateTaxQuote",
    "clearExpiredRows", "confirmSummary", "countOtpStoreChannelSend", "createPostgresDatabase", "createTursoDatabase", "deriveRuntimeSecretsFromEnv",
    "emptyPluginGrantRequest", "exportAnalyticsReportCsv", "feedPositionFrom", "flushTrackingDeliveries", "foldInventoryLedgerV2", "getAllowedCountries",
    "getAvailableOrderStatusTransitions", "getObjectRecord", "getPageBySlug", "getPluginKv", "isPluginCronSchedule", "isWarrantyCode",
    "listApprovedEventPlugins", "listDuePluginEventDeliveries", "listDueWebhookDeliveries", "listOrderDisputes", "listOrderTimeline", "listPluginMigrations",
    "optionFacetKey", "parseImportText", "parseSeoDiscoverySettings", "parseSeoReturnPolicySettings", "pluginDueForStorageMeasurement", "presentShopMinor",
    "processEventDispatch", "prunePluginCronRuns", "purgeExpiredTrackingSignals", "putObjectRecord", "queuedRecommendationRefresh",
    "rankRecommendationRows", "readPendingTotpMethodChallenge", "readSentStorefrontThemeDocument", "readStorefrontCheckoutFence", "readThemeEditorMessage",
    "reserveStockBatch", "resolveCollectionProductsBatch", "runTrackingSweep", "staffAttemptCount", "validateDvcEntries",
  ],
};

const SHIPPED = /^(?:packages\/(?:core|shared|database)|apps\/api)\/src\//;
const TEST = /\.(?:test|spec|scenario|recount|corpus|assertions|bench|invariant|testing|history|scale-store)\.|fixture|\/testing\/|\/testing\.ts|__tests__|\/eval\/|\/e2e\/|test-support|^tests\//;
/** A package whose exports are its product: a name it passes on is used. */
const PUBLISHED = /^packages\/(?:plugin-sdk|cli|api-client)\//;

const withoutComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
const withoutReexports = (text) => text.replace(/export\s+(?:type\s+)?\{[^}]*\}(?:\s*from\s*["'][^"']+["'])?;?/g, "");

/** `files`: [path, text] of the repository's code. Returns `path name` of each exported value nothing shipped uses. */
export function testOnlyExports(files) {
  const uses = new Map();
  const code = files.filter(([path]) => !TEST.test(path)).map(([path, text]) => [path, withoutComments(text)]);
  for (const [path, text] of code) {
    for (const name of (PUBLISHED.test(path) ? text : withoutReexports(text)).match(/[A-Za-z_$][\w$]*/g) ?? []) uses.set(name, (uses.get(name) ?? 0) + 1);
  }
  return code.filter(([path]) => SHIPPED.test(path) && !path.includes(".gen.")).flatMap(([path, text]) =>
    [...withoutReexports(text).matchAll(/^export (?:async )?(?:function\*?|const|class|let) ([A-Za-z_$][\w$]*)/gm)]
      .filter(([, name]) => uses.get(name) === 1)
      .map(([, name]) => `${path} ${name}`));
}

export function problems(found, kept = KEPT) {
  const names = new Set(found.map((entry) => entry.split(" ")[1]));
  const allowed = new Set(Object.values(kept).flat());
  return [
    ...found.filter((entry) => !allowed.has(entry.split(" ")[1])).map((entry) => `${entry}: no shipped code uses it. Remove it (and its test), or list it in KEPT with a reason.`),
    ...[...allowed].filter((name) => !names.has(name)).map((name) => `${name}: listed in KEPT, but shipped code uses it now or it is gone. Take it off the list.`),
  ];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const paths = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "--", "packages", "apps", "plugins", "scripts", "internal", "tests", "rules"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 })
    .split("\n").filter((path) => /\.(?:ts|tsx|mts|mjs|js|astro|jsonc?)$/.test(path) && !/\/migrations\/|\.(?:snapshot|breaks|gen)\.|^scripts\/test-only-exports\./.test(path));
  const files = paths.flatMap((path) => {
    try { return [[path, readFileSync(`${root}/${path}`, "utf8")]]; } catch { return []; }
  });
  const out = problems(testOnlyExports(files));
  for (const line of out) console.error(line);
  console.log(out.length === 0 ? "Every exported value is used by shipped code, or listed with its reason." : `${out.length} problem(s).`);
  process.exitCode = out.length === 0 ? 0 : 1;
}

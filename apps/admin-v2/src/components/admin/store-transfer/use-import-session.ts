// One import in the dashboard, from the chosen file to the finished run:
// reading and mapping the CSV in the browser, the server dry run, the write
// in idempotent batches with the dry run's revisions, and the images after.
// Nothing is kept outside the page: closing it and uploading the same file
// again resumes, because every batch skips what is already done.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  postApiV1AdminImportCustomers,
  postApiV1AdminImportInventory,
  postApiV1AdminImportProductImages,
  postApiV1AdminImportProducts,
} from "@scalius/api-client/sdk";
import { readImportFile, ImportFileError, type ImportFile } from "@scalius/shared/store-transfer/detect";
import { CsvParseError } from "@scalius/shared/store-transfer/csv";
import { buildFailedRowsCsv, buildImportIssuesCsv, type ImportIssue } from "@scalius/shared/store-transfer/issues";
import {
  PRODUCT_IMAGE_BATCH_DEFAULT,
  PRODUCT_IMPORT_BATCH_DEFAULT,
  productImageJobs,
  type ProductImportItem,
} from "@scalius/shared/store-transfer/products";
import { CUSTOMER_IMPORT_BATCH_DEFAULT, type CustomerImportItem } from "@scalius/shared/store-transfer/customers";
import { INVENTORY_IMPORT_BATCH_DEFAULT, type InventoryImportItem } from "@scalius/shared/store-transfer/inventory";
import { useLocale } from "~/i18n";
import { apiData } from "~/lib/api";
import { dashboardNumberStyle } from "~/lib/number-style";
import { useStoreDefaultsVersion } from "~/lib/store-time-zone";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { planImport, type ImportKind, type ImportPlan, type PlanOptions } from "./import-plan";
import { chunkImageJobs, newImportRunId, runInBatches, runPool, type BatchResponse } from "./import-runner";
import { mergeIssues, serverIssues, type ServerResult } from "./import-issues";
import type { ImageFailure, ImportCounts } from "./ImportProgress";
import { saveCsv } from "./export-download";

type Plannable = Exclude<ImportPlan, { kind: "unknown" | "mismatch" }>;

interface ItemResult extends ServerResult {
  productId?: string | null;
  customerId?: string | null;
  aggregateRevision?: number | null;
  previousOnHand?: number | null;
}

interface ReferenceTotals {
  brands: Set<string>;
  categories: Set<string>;
  attributes: Set<string>;
}

export type FileState =
  | { status: "empty" }
  | { status: "reading"; name: string; bytes: number; size: number }
  | { status: "error"; name: string; message: string; line?: number }
  | { status: "ready"; name: string; file: ImportFile };

export interface PreviewState {
  checking: { done: number; total: number } | null;
  results: ItemResult[];
  references: { brands: number; categories: number; attributes: number };
  error: string | null;
}

export interface RunState {
  status: "idle" | "running" | "done";
  phase: "items" | "images";
  done: number;
  total: number;
  results: ItemResult[];
  imageAttached: number;
  imageFailures: ImageFailure[];
  stopping: boolean;
  stopped: boolean;
  error: string | null;
}

const EMPTY_PREVIEW: PreviewState = { checking: null, results: [], references: { brands: 0, categories: 0, attributes: 0 }, error: null };

const IDLE_RUN: RunState = {
  status: "idle", phase: "items", done: 0, total: 0, results: [], imageAttached: 0, imageFailures: [], stopping: false, stopped: false, error: null,
};

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

function fileErrorKey(error: unknown): { message: string; line?: number } {
  if (error instanceof ImportFileError) return { message: error.code };
  if (error instanceof CsvParseError) return { message: error.message, line: error.line };
  return { message: "unreadable" };
}

/** Sends one batch of `kind` items, returning the endpoint's progress fields. */
function sender(plan: Plannable, dryRun: boolean, runId: string, references?: ReferenceTotals) {
  if (plan.kind === "products") {
    return async (items: ProductImportItem[]): Promise<BatchResponse<ItemResult>> => {
      const data = await apiData(postApiV1AdminImportProducts({ body: { mode: plan.mode, dryRun, items } }));
      if (references) {
        data.references.brandsToCreate.forEach((name) => references.brands.add(name.toLowerCase()));
        data.references.categoriesToCreate.forEach((name) => references.categories.add(name.toLowerCase()));
        data.references.attributesToCreate.forEach((name) => references.attributes.add(name.toLowerCase()));
      }
      return data as unknown as BatchResponse<ItemResult>;
    };
  }
  if (plan.kind === "customers") {
    return async (items: CustomerImportItem[]): Promise<BatchResponse<ItemResult>> =>
      (await apiData(postApiV1AdminImportCustomers({ body: { mode: plan.mode, dryRun, items } }))) as unknown as BatchResponse<ItemResult>;
  }
  return async (items: InventoryImportItem[]): Promise<BatchResponse<ItemResult>> =>
    (await apiData(postApiV1AdminImportInventory({ body: { dryRun, runId, items } }))) as unknown as BatchResponse<ItemResult>;
}

const BATCH_SIZE: Record<Plannable["kind"], number> = {
  products: PRODUCT_IMPORT_BATCH_DEFAULT,
  customers: CUSTOMER_IMPORT_BATCH_DEFAULT,
  inventory: INVENTORY_IMPORT_BATCH_DEFAULT,
};

/**
 * `priceIncrementMinor`: the store's (Settings → Store details); imported prices are multiples of it.
 *
 * The session owns one current file at a time. Every asynchronous step works
 * for the file it started with: choosing another file, or closing the
 * dialog, aborts the read, the dry run and any run of the file before, and a
 * step whose file is no longer current changes nothing. What belongs to a
 * file (its rounding choice, its preview) starts over with each new file.
 */
export function useImportSession(kind: ImportKind, currencyCode: string, priceIncrementMinor: number) {
  const [fileState, setFileState] = useState<FileState>({ status: "empty" });
  const [options, setOptions] = useState<Omit<PlanOptions, "kind" | "currency" | "numbers">>({
    // As in Shopify, an import adds what is new and leaves the store's own records alone until asked.
    productMode: kind === "inventory" ? "inventory" : "create",
    customerMode: "create",
    extraOptions: "keep",
    roundPrices: false,
    categorySource: "auto",
  });
  const [preview, setPreview] = useState<PreviewState>(EMPTY_PREVIEW);
  const [run, setRun] = useState<RunState>(IDLE_RUN);
  /** The current file's read: replaced (and aborted) by the next file or a reset. */
  const fileRead = useRef<AbortController | null>(null);
  const previewAbort = useRef<AbortController | null>(null);
  const runAbort = useRef<AbortController | null>(null);
  const runId = useRef(newImportRunId());
  const currency = useMemo(
    () => ({ code: currencyCode, decimalPlaces: getDecimalPlaces(currencyCode), priceIncrementMinor }),
    [currencyCode, priceIncrementMinor],
  );

  // The store's country may arrive after the dialog opened: the file is read again then.
  const locale = useLocale();
  const storeDefaults = useStoreDefaultsVersion();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const numbers = useMemo(dashboardNumberStyle, [locale, storeDefaults]);

  const plan = useMemo<ImportPlan | null>(() => {
    if (fileState.status !== "ready") return null;
    return planImport(fileState.file, { ...options, kind, currency, numbers });
  }, [fileState, options, kind, currency, numbers]);

  // Prices with paisa in a taka store: a fact of the file, counted whether or
  // not they are being rounded, so the choice stays visible while it is on.
  const fractionalPrices = plan?.kind === "products" ? plan.stats.impreciseAmounts : 0;

  /** Ends whatever the current file started: nothing it still has in flight may land. */
  const abandonFile = useCallback(() => {
    fileRead.current?.abort();
    fileRead.current = null;
    previewAbort.current?.abort();
    runAbort.current?.abort();
  }, []);

  /** Rounding is decided per file, after seeing its prices. */
  const forgetFileChoices = useCallback(() => {
    setOptions((current) => (current.roundPrices ? { ...current, roundPrices: false } : current));
  }, []);

  const readFile = useCallback(async (file: File) => {
    abandonFile();
    const read = new AbortController();
    fileRead.current = read;
    setRun(IDLE_RUN);
    setPreview(EMPTY_PREVIEW);
    forgetFileChoices();
    setFileState({ status: "reading", name: file.name, bytes: 0, size: file.size });
    try {
      const parsed = await readImportFile(file, {
        signal: read.signal,
        onProgress: (bytes) => {
          if (!read.signal.aborted) setFileState((current) => current.status === "reading" ? { ...current, bytes } : current);
        },
      });
      if (read.signal.aborted) return;
      runId.current = newImportRunId();
      setFileState({ status: "ready", name: file.name, file: parsed });
    } catch (error) {
      if (read.signal.aborted) return;
      setFileState({ status: "error", name: file.name, ...fileErrorKey(error) });
    } finally {
      if (fileRead.current === read) fileRead.current = null;
    }
  }, [abandonFile, forgetFileChoices]);

  const reset = useCallback(() => {
    abandonFile();
    forgetFileChoices();
    setFileState({ status: "empty" });
    setRun(IDLE_RUN);
    setPreview(EMPTY_PREVIEW);
  }, [abandonFile, forgetFileChoices]);

  // The server dry run, again whenever the plan changes (an option was chosen).
  useEffect(() => {
    previewAbort.current?.abort();
    if (!plan || plan.kind === "unknown" || plan.kind === "mismatch" || plan.items.length === 0) {
      setPreview(EMPTY_PREVIEW);
      return;
    }
    const controller = new AbortController();
    previewAbort.current = controller;
    const references: ReferenceTotals = { brands: new Set(), categories: new Set(), attributes: new Set() };
    const items = plan.items as unknown[];
    setPreview({ checking: { done: 0, total: items.length }, results: [], references: { brands: 0, categories: 0, attributes: 0 }, error: null });
    const send = sender(plan, true, runId.current, references) as (batch: unknown[]) => Promise<BatchResponse<ItemResult>>;
    void runInBatches(items, {
      send,
      size: BATCH_SIZE[plan.kind] * 2,
      signal: controller.signal,
      onProgress: ({ done, total }) => {
        if (!controller.signal.aborted) setPreview((current) => ({ ...current, checking: { done, total } }));
      },
    }).then(({ results, completed }) => {
      if (controller.signal.aborted || !completed) return;
      setPreview({
        checking: null,
        results,
        references: { brands: references.brands.size, categories: references.categories.size, attributes: references.attributes.size },
        error: null,
      });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setPreview((current) => ({ ...current, checking: null, error: errorMessage(error) }));
    });
    return () => controller.abort();
  }, [plan]);

  const plannable = plan && plan.kind !== "unknown" && plan.kind !== "mismatch" ? plan : null;

  const stats = useMemo(() => {
    const counts = { create: 0, update: 0, skip: 0, failed: 0 };
    if (!plannable) return counts;
    for (const result of preview.results) {
      if (result.status === "would_create") counts.create += 1;
      else if (result.status === "would_update") counts.update += 1;
      else if (result.status === "would_skip") counts.skip += 1;
      else if (result.status === "failed") counts.failed += 1;
    }
    // Rows the mapper refused never reached the server.
    counts.failed += plannable.kind === "products"
      ? plannable.stats.failedProducts
      : new Set(plannable.issues.filter((issue) => issue.severity === "error").map((issue) => issue.line)).size;
    return counts;
  }, [plannable, preview.results]);

  const issues = useMemo<ImportIssue[]>(() => {
    if (!plannable) return [];
    return mergeIssues(plannable.issues, serverIssues(plannable, preview.results), serverIssues(plannable, run.results));
  }, [plannable, preview.results, run.results]);

  /** Items worth sending: what the dry run would create or update, with the revision or count it saw. */
  const writable = useMemo(() => {
    if (!plannable) return [];
    const byRef = new Map(preview.results.map((result) => [result.ref, result]));
    const items = plannable.items as Array<ProductImportItem | CustomerImportItem | InventoryImportItem>;
    return items.flatMap((item) => {
      const result = byRef.get(item.ref);
      if (!result || (result.status !== "would_create" && result.status !== "would_update")) return [];
      if (plannable.kind === "products" && result.status === "would_update" && result.productId && result.aggregateRevision) {
        return [{ ...(item as ProductImportItem), expected: { productId: result.productId, aggregateRevision: result.aggregateRevision } }];
      }
      if (plannable.kind === "inventory" && typeof result.previousOnHand === "number") {
        return [{ ...(item as InventoryImportItem), expectedOnHand: result.previousOnHand }];
      }
      return [item];
    });
  }, [plannable, preview.results]);

  /**
   * The file's images with the product each belongs to: every product it names that is in the store,
   * but in "Add new only" just the ones `written` by this import, since the store's own stay as they are.
   */
  const imageJobsFor = useCallback((written: readonly ItemResult[]) => {
    if (!plannable || plannable.kind !== "products" || plannable.mode === "price") return [];
    const inStore = plannable.mode === "create"
      ? written.filter((result) => result.status === "created")
      : [...preview.results, ...written].filter((result) => result.status !== "failed");
    const productIds = new Map(inStore.flatMap((result) => (result.productId ? [[result.ref, result.productId] as const] : [])));
    return plannable.items.flatMap((item) => {
      const productId = productIds.get(item.ref);
      return productId && item.images.length > 0 ? [{ productId, images: productImageJobs(item) }] : [];
    });
  }, [plannable, preview.results]);

  /** Images of products the file names that will be (or already are) in the store; in "Add new only", of the new ones. */
  const imageCount = useMemo(() => {
    if (!plannable || plannable.kind !== "products" || plannable.mode === "price") return 0;
    const importable = new Set(preview.results
      .filter((result) => (plannable.mode === "create" ? result.status === "would_create" : result.status !== "failed"))
      .map((result) => result.ref));
    return plannable.items.reduce((sum, item) => sum + (importable.has(item.ref) ? item.images.length : 0), 0);
  }, [plannable, preview.results]);

  const attachImages = useCallback(async (
    jobs: Array<{ productId: string; images: ReturnType<typeof productImageJobs> }>,
    signal: AbortSignal,
  ) => {
    let pending = chunkImageJobs(jobs, PRODUCT_IMAGE_BATCH_DEFAULT);
    const total = pending.reduce((sum, job) => sum + job.images.length, 0);
    let done = 0;
    let attached = 0;
    const failures: ImageFailure[] = [];
    /** Images that got an answer, so the ones a stop or the last round left can be listed as not attached. */
    const answered = new Set<string>();
    const key = (productId: string, url: string) => `${productId}\n${url}`;
    setRun((current) => ({ ...current, phase: "images", done: 0, total }));
    // Images left pending (the request ran out of time) go round again, a few times at most.
    for (let round = 0; round < 4 && pending.length > 0 && !signal.aborted; round += 1) {
      const again: typeof pending = [];
      await runPool(pending, 3, async (job) => {
        try {
          const data = await apiData(postApiV1AdminImportProductImages({ body: { items: [job] } }));
          const result = data.results[0];
          const retry = job.images.filter((image) => result?.images.find((entry) => entry.url === image.url)?.status === "pending");
          if (retry.length > 0) again.push({ ...job, images: retry });
          for (const image of result?.images ?? []) {
            if (image.status === "pending") continue;
            answered.add(key(job.productId, image.url));
            done += 1;
            if (image.status === "attached") attached += 1;
            if (image.status === "failed") failures.push({ url: image.url, message: image.message ?? result?.error ?? null });
          }
        } catch (error) {
          done += job.images.length;
          for (const image of job.images) answered.add(key(job.productId, image.url));
          failures.push(...job.images.map((image) => ({ url: image.url, message: errorMessage(error) })));
        }
        setRun((current) => ({ ...current, done, imageAttached: attached, imageFailures: [...failures] }));
      }, signal);
      pending = again;
    }
    // Stopped, or still pending after the last round: not attached, so a retry can still reach them.
    for (const job of jobs) {
      for (const image of job.images) {
        if (!answered.has(key(job.productId, image.url))) failures.push({ url: image.url, message: null });
      }
    }
    setRun((current) => ({ ...current, imageFailures: [...failures] }));
    return { attached, failures };
  }, []);

  const start = useCallback(async () => {
    if (!plannable) return;
    // A product file with nothing new may still have images to finish.
    if (writable.length === 0 && plannable.kind !== "products") return;
    const controller = new AbortController();
    runAbort.current = controller;
    setRun({ ...IDLE_RUN, status: "running", total: writable.length });
    const send = sender(plannable, false, runId.current) as (batch: unknown[]) => Promise<BatchResponse<ItemResult>>;
    let results: ItemResult[] = [];
    // The same file again leaves the products added so far as they are: their images are listed for a retry here.
    const unfinishedImages = (written: readonly ItemResult[]): ImageFailure[] => (plannable.kind === "products" && plannable.mode === "create"
      ? imageJobsFor(written).flatMap((job) => job.images.map((image) => ({ url: image.url, message: null })))
      : []);
    try {
      const outcome = await runInBatches(writable as unknown[], {
        send,
        size: BATCH_SIZE[plannable.kind],
        signal: controller.signal,
        onProgress: ({ done, total, results: partial }) => setRun((current) => ({ ...current, done, total, results: [...partial] })),
      });
      results = outcome.results;
      if (!outcome.completed) {
        setRun((current) => ({ ...current, status: "done", results, imageFailures: unfinishedImages(results), stopped: true, stopping: false }));
        return;
      }
      const jobs = imageJobsFor(results);
      if (jobs.length > 0) await attachImages(jobs, controller.signal);
      setRun((current) => ({ ...current, status: "done", results, stopped: controller.signal.aborted, stopping: false }));
    } catch (error) {
      setRun((current) => ({
        ...current,
        status: "done",
        results: current.results,
        imageFailures: current.phase === "items" ? unfinishedImages(current.results) : current.imageFailures,
        error: errorMessage(error),
        stopping: false,
      }));
    }
  }, [plannable, writable, imageJobsFor, attachImages]);

  const stop = useCallback(() => {
    runAbort.current?.abort();
    setRun((current) => ({ ...current, stopping: true }));
  }, []);

  const retryImages = useCallback(async () => {
    const failedUrls = new Set(run.imageFailures.map((failure) => failure.url));
    const jobs = imageJobsFor(run.results).flatMap((job) => {
      const images = job.images.filter((image) => failedUrls.has(image.url));
      return images.length > 0 ? [{ ...job, images }] : [];
    });
    const controller = new AbortController();
    runAbort.current = controller;
    setRun((current) => ({ ...current, status: "running", imageFailures: [], stopping: false, stopped: false }));
    const before = run.imageAttached;
    const outcome = await attachImages(jobs, controller.signal);
    setRun((current) => ({
      ...current,
      status: "done",
      imageAttached: before + outcome.attached,
      imageFailures: outcome.failures,
      stopped: controller.signal.aborted,
      stopping: false,
    }));
  }, [imageJobsFor, run.results, run.imageFailures, run.imageAttached, attachImages]);

  const counts = useMemo<ImportCounts>(() => {
    const value = { created: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0 };
    for (const result of run.results) {
      if (result.status === "created") value.created += 1;
      else if (result.status === "updated") value.updated += 1;
      else if (result.status === "unchanged") value.unchanged += 1;
      else if (result.status === "skipped") value.skipped += 1;
      else if (result.status === "failed") value.failed += 1;
    }
    // The dry run already showed these as in the store or not importable.
    value.skipped += stats.skip;
    value.failed += stats.failed;
    return value;
  }, [run.results, stats]);

  const downloadReport = useCallback(() => {
    saveCsv(buildImportIssuesCsv(issues), "import-report.csv");
  }, [issues]);

  const downloadFailedRows = useCallback(() => {
    if (fileState.status !== "ready") return;
    saveCsv(buildFailedRowsCsv(fileState.file.table.headers, fileState.file.table.rows, issues), "import-rows-to-fix.csv");
  }, [fileState, issues]);

  const setOption = useCallback(<K extends keyof typeof options>(key: K, value: (typeof options)[K]) => {
    setOptions((current) => ({ ...current, [key]: value }));
  }, []);

  return {
    fileState,
    readFile,
    reset,
    options,
    setOption,
    plan,
    preview,
    stats,
    issues,
    writable,
    imageCount,
    fractionalPrices,
    run,
    start,
    stop,
    retryImages,
    counts,
    downloadReport,
    downloadFailedRows,
  };
}

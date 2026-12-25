// Store setup's optional last step for a taka store: start with sample
// products (DummyJSON's placeholder catalog, priced in taka) so the
// storefront has something to show before the merchant's own products.
// The products go through the sample import (the product import and its
// image import, plus a record of what it created), shown sold out so nobody
// can order them; Home's setup guide does not count them and removes them in
// one action, keeping any the merchant edited.
import { useEffect, useRef, useState } from "react";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Progress } from "~/components/ui/progress";
import { formatNumber, useMessages } from "~/i18n";
import { storeSetupMessages } from "~/i18n/store-setup";
import { AdminApiResponseError } from "~/lib/admin-api-error";
import type { ProductImportItem } from "@scalius/shared/store-transfer/products";
import { addSampleCatalog, loadSampleCatalog, type SampleOutcome, type SampleProgress } from "./sample-catalog-runner";

type State =
  | { status: "loading" }
  | { status: "unavailable" }
  | { status: "ready"; items: ProductImportItem[] }
  | { status: "running"; items: ProductImportItem[]; progress: SampleProgress }
  | { status: "done"; items: ProductImportItem[]; outcome: SampleOutcome }
  | { status: "failed"; items: ProductImportItem[] };

export function SampleCatalogStep({ onDone }: { onDone: () => void }) {
  const t = useMessages(storeSetupMessages);
  const [state, setState] = useState<State>({ status: "loading" });
  const abort = useRef<AbortController | null>(null);

  useEffect(() => {
    let live = true;
    loadSampleCatalog()
      .then((items) => { if (live) setState({ status: "ready", items }); })
      .catch(() => { if (live) setState({ status: "unavailable" }); });
    return () => {
      live = false;
      abort.current?.abort();
    };
  }, []);

  async function add(items: ProductImportItem[]) {
    const controller = new AbortController();
    abort.current = controller;
    setState({ status: "running", items, progress: { phase: "products", done: 0, total: items.length } });
    try {
      const outcome = await addSampleCatalog(items, {
        signal: controller.signal,
        onProgress: (progress) => setState((current) => current.status === "running" ? { ...current, progress } : current),
      });
      setState({ status: "done", items, outcome });
    } catch (error) {
      if (error instanceof AdminApiResponseError && error.status === 403) setState({ status: "unavailable" });
      else setState({ status: "failed", items });
    }
  }

  const count = state.status === "loading" || state.status === "unavailable" ? null : state.items.length;
  const progress = state.status === "running" ? state.progress : null;
  return (
    <section className="flex flex-col gap-4" aria-labelledby="sample-catalog-title" aria-busy={state.status === "loading" || state.status === "running"}>
      <header className="flex flex-col gap-1">
        <h1 id="sample-catalog-title" className="text-heading-lg font-semibold">{t("sampleTitle")}</h1>
        {count !== null ? <p className="text-body text-muted-foreground">{t("sampleBody", { count })}</p> : null}
      </header>

      {state.status === "loading" ? <p className="text-body text-muted-foreground">{t("sampleLoading")}</p> : null}
      {state.status === "unavailable" ? (
        <Alert><AlertDescription>{t("sampleUnavailable")}</AlertDescription></Alert>
      ) : null}
      {state.status === "failed" ? (
        <Alert variant="destructive"><AlertDescription>{t("sampleFailed")}</AlertDescription></Alert>
      ) : null}
      {state.status === "ready" ? <p className="text-body">{t("sampleNote")}</p> : null}
      {progress ? (
        <div className="flex flex-col gap-2" role="status">
          <p className="text-body tabular-nums">
            {t(progress.phase === "photos" ? "samplePhotos" : "sampleAdding", { done: formatNumber(progress.done), total: formatNumber(progress.total) })}
          </p>
          <Progress value={progress.total > 0 ? (progress.done / progress.total) * 100 : 0} aria-label={t("sampleTitle")} />
        </div>
      ) : null}
      {state.status === "done" ? (
        <div className="flex flex-col gap-1" role="status">
          <p className="text-body font-medium">{t("sampleDone", { count: state.outcome.products })}</p>
          {state.outcome.skipped > 0 ? (
            <p className="text-body text-muted-foreground">{t("sampleSkipped", { count: state.outcome.skipped })}</p>
          ) : null}
          {state.outcome.photoFailures > 0 ? (
            <p className="text-body text-muted-foreground">{t("samplePhotosFailed", { count: state.outcome.photoFailures })}</p>
          ) : null}
          <p className="text-body text-muted-foreground">{t("sampleNote")}</p>
        </div>
      ) : null}

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        {state.status === "running" ? (
          <Button type="button" variant="ghost" onClick={() => abort.current?.abort()}>{t("sampleStop")}</Button>
        ) : state.status === "done" ? (
          <Button type="button" onClick={onDone}>{t("countryAppsDone")}</Button>
        ) : (
          <>
            <Button type="button" variant="ghost" onClick={onDone}>{t("skip")}</Button>
            {state.status === "ready" || state.status === "failed" ? (
              <Button type="button" onClick={() => void add(state.items)}>{state.status === "failed" ? t("retry") : t("sampleAdd")}</Button>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}

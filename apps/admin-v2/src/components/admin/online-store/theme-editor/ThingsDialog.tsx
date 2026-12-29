/** Choosing many of the store's things at once (products, categories, pages, posts): found by name, ticked, given something in one press. */
import { useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { useDebounce } from "~/hooks/use-debounce";
import { useMessages } from "~/i18n";
import { onlineStoreCommonMessages } from "~/i18n/online-store-common";
import { navigationResourcesQueryOptions, type NavigationContentType, type NavigationResourceType } from "~/lib/api-query-options/navigation";

/** What one request may name (`layouts/assign`). */
const THINGS_MAX = 100;

export function ThingsDialog({ open, onOpenChange, type, contentType, title, description, confirmLabel, onConfirm }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  type: NavigationResourceType;
  contentType?: NavigationContentType;
  title: string;
  description: string;
  confirmLabel: (count: number) => string;
  onConfirm: (ids: string[]) => Promise<void>;
}) {
  const t = useMessages(onlineStoreCommonMessages);
  const [search, setSearch] = useState("");
  const [chosen, setChosen] = useState<readonly string[]>([]);
  const [busy, setBusy] = useState(false);
  const query = useDebounce(search.trim(), 250);
  const list = useInfiniteQuery({ ...navigationResourcesQueryOptions({ type, contentType, query, limit: 50 }), enabled: open });
  const things = list.data?.pages.flatMap((page) => page.items) ?? [];
  const toggle = (id: string) => setChosen((current) => (current.includes(id) ? current.filter((each) => each !== id) : current.length < THINGS_MAX ? [...current, id] : current));
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <Input type="search" aria-label={t("search")} placeholder={t("search")} value={search} onChange={(event) => setSearch(event.target.value)} autoFocus />
        {/* One height for every answer: the dialog never changes size under the pointer. */}
        <div className="-mx-2 h-72 overflow-y-auto overscroll-contain" aria-busy={list.isFetching}>
          {list.isError && things.length === 0 ? (
            <div role="alert" className="space-y-2 p-2">
              <p className="text-body text-muted-foreground">{t("loadFailed")}</p>
              <Button type="button" variant="outline" size="sm" onClick={() => void list.refetch()}>{t("retry")}</Button>
            </div>
          ) : things.length === 0 ? (
            <p role="status" className="p-2 text-body text-muted-foreground">{t(list.isPending ? "searching" : "noResults")}</p>
          ) : (
            <ul>
              {things.map((thing) => (
                <li key={thing.id}>
                  <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-2 text-body hover:bg-muted sm:pointer-fine:min-h-9">
                    <Checkbox checked={chosen.includes(thing.id)} onCheckedChange={() => toggle(thing.id)} />
                    <span className="min-w-0 flex-1 truncate" title={thing.name}>{thing.name}</span>
                  </label>
                </li>
              ))}
            </ul>
          )}
          {list.hasNextPage ? (
            <Button type="button" variant="ghost" className="w-full" loading={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>{t("loadMore")}</Button>
          ) : null}
        </div>
        <DialogFooter>
          <Button
            type="button"
            disabled={chosen.length === 0}
            loading={busy}
            onClick={() => {
              setBusy(true);
              void onConfirm([...chosen]).finally(() => setBusy(false));
            }}
          >
            {confirmLabel(chosen.length)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

import * as React from "react";
import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import { Check, ChevronsUpDown, Loader2, Search, X } from "lucide-react";

import { cn } from "@scalius/shared/utils";
import { useDebounce } from "~/hooks/use-debounce";
import { useMessages } from "~/i18n";
import { comboboxMessages } from "~/i18n/combobox";
import { useFieldControl } from "./field-context";
import { searchFieldProps, selectTriggerClassName } from "./input";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";

export interface SearchableSelectOption {
  value: string;
  label: string;
  /** Muted text after the label, e.g. a place's parents ("Mirpur-2 · Dhaka"); under it beside a picture. */
  description?: string;
  /** A small picture of the option, before its label; hidden from a screen reader, which hears the label. */
  picture?: React.ReactNode;
  /** What choosing it does, under the label in the list; the closed field shows the label alone. */
  help?: string;
  /** Options with the same group sit under one heading, in the order given. */
  group?: string;
  keywords?: string[];
  disabled?: boolean;
}

/** One page of a server-searched list. */
interface SearchableSelectPage {
  options: SearchableSelectOption[];
  hasMore: boolean;
}

/**
 * Loads one page for the typed search (already trimmed and debounced; never
 * put it in a page URL). Pages start at 1.
 */
export type SearchableSelectLoader = (request: {
  search: string;
  page: number;
  signal: AbortSignal;
}) => Promise<SearchableSelectPage>;

interface CommonProps {
  value?: string;
  /** `option` is null when the choice is cleared. */
  onValueChange: (value: string, option: SearchableSelectOption | null) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyMessage?: string;
  /**
   * Offered when nothing matches the typed search (Shopify's "Add 'Acme'"):
   * the label for the search and what to do; the list closes first.
   */
  emptyAction?: { label: (search: string) => string; onSelect: (search: string) => void };
  disabled?: boolean;
  required?: boolean;
  id?: string;
  ariaLabel?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean | "true" | "false";
  /** Width and layout of the field (it is a block of its own). */
  triggerClassName?: string;
  /** Shows an × that clears the choice (`onValueChange("", null)`). */
  clearable?: boolean;
  /** The chosen option's label while its page is not loaded (async lists). */
  selectedLabel?: string;
  /** The field is waiting for something else (e.g. its parent's list). */
  busy?: boolean;
  triggerRef?: React.Ref<HTMLButtonElement>;
  onBlur?: React.FocusEventHandler<HTMLButtonElement>;
  onFocus?: React.FocusEventHandler<HTMLButtonElement>;
  onOpenChange?: (open: boolean) => void;
  /**
   * Draws the search box. A fixed list shows it only when it is long enough to
   * need one (`SEARCH_MIN_OPTIONS`); a server-searched list always does. The
   * list still takes typing and arrow keys without it.
   */
  searchable?: boolean;
}

/** A short list (a status, a yes/no) is read, not searched. */
export const SEARCH_MIN_OPTIONS = 8;

interface StaticProps extends CommonProps {
  options: readonly SearchableSelectOption[];
  /** Render at most this many matches; the selected one is always kept. */
  maxVisibleOptions?: number;
  load?: never;
  queryKey?: never;
}

interface AsyncProps extends CommonProps {
  /** Server search with paging: for lists that can be large. */
  load: SearchableSelectLoader;
  /** Identifies the source (and its filters, e.g. the parent) for caching. */
  queryKey: readonly unknown[];
  options?: never;
  maxVisibleOptions?: never;
}

export type SearchableSelectProps = StaticProps | AsyncProps;

/**
 * The dashboard's combobox: a searchable list in a popover. Use it whenever
 * choosing one option, including fixed enums. Give it `load` + `queryKey`
 * when the source is large (server search, paged).
 */
export function SearchableSelect(fieldProps: SearchableSelectProps) {
  // Inside a `Field`, the trigger takes the field's id, help and invalid state.
  const props = useFieldControl(fieldProps);
  return props.load ? <AsyncSearchableSelect {...props} /> : <StaticSearchableSelect {...(props as StaticProps)} />;
}

function StaticSearchableSelect({ options, maxVisibleOptions, searchable, ...common }: StaticProps) {
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const filtered = React.useMemo(
    () =>
      options.filter((option) => {
        if (!normalizedQuery) return true;
        return [option.label, option.value, option.description ?? "", option.help ?? "", ...(option.keywords ?? [])].some((term) =>
          term.toLocaleLowerCase().includes(normalizedQuery),
        );
      }),
    [normalizedQuery, options],
  );
  const limit = maxVisibleOptions === undefined ? undefined : Math.max(1, Math.trunc(maxVisibleOptions));
  const visible = React.useMemo(() => {
    if (limit === undefined || filtered.length <= limit) return filtered;
    const first = filtered.slice(0, limit);
    const selected = filtered.find((option) => option.value === common.value);
    if (!selected || first.some((option) => option.value === selected.value)) return first;
    return [selected, ...first.slice(0, Math.max(0, limit - 1))];
  }, [filtered, limit, common.value]);

  return (
    <ComboboxView
      {...common}
      open={open}
      setOpen={setOpen}
      query={query}
      setQuery={setQuery}
      options={visible}
      showSearch={searchable ?? options.length >= SEARCH_MIN_OPTIONS}
      selectedOption={options.find((option) => option.value === common.value)}
      state="ready"
      hidden={{ shown: visible.length, total: filtered.length }}
    />
  );
}

function AsyncSearchableSelect({ load, queryKey, ...common }: AsyncProps) {
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const search = useDebounce(query.trim(), 250);
  const pages = useInfiniteQuery({
    queryKey: [...queryKey, "searchable-select", search],
    queryFn: ({ pageParam, signal }) => load({ search, page: pageParam, signal }),
    initialPageParam: 1,
    getNextPageParam: (last, all) => (last.hasMore ? all.length + 1 : undefined),
    enabled: open && !common.disabled,
    placeholderData: keepPreviousData,
    staleTime: 5 * 60 * 1000,
    retry: false,
  });
  const options = React.useMemo(() => {
    const seen = new Set<string>();
    return (pages.data?.pages ?? []).flatMap((page) => page.options).filter((option) => {
      if (seen.has(option.value)) return false;
      seen.add(option.value);
      return true;
    });
  }, [pages.data]);

  return (
    <ComboboxView
      {...common}
      open={open}
      setOpen={setOpen}
      query={query}
      setQuery={setQuery}
      options={options}
      selectedOption={options.find((option) => option.value === common.value)}
      state={pages.isError && !pages.data ? "error" : pages.isPending ? "loading" : "ready"}
      searching={pages.isFetching && !pages.isFetchingNextPage}
      // The rows are the last search's until this one's own pages are in.
      outdated={search !== query.trim() || pages.isPending || pages.isPlaceholderData}
      hasMore={pages.hasNextPage}
      loadingMore={pages.isFetchingNextPage}
      pageFailed={pages.isFetchNextPageError}
      onLoadMore={() => void pages.fetchNextPage()}
      onRetry={() => void pages.refetch()}
    />
  );
}

/**
 * The row the typed text means: the one it names exactly (a scanned barcode, a
 * SKU, a full name), else the first. -1 when that one cannot be picked: Enter
 * must not take its neighbour.
 */
function meantIndex(options: readonly SearchableSelectOption[], query: string): number {
  const typed = query.trim().toLocaleLowerCase();
  const exact = typed
    ? options.flatMap((option, index) => ([option.label, ...(option.keywords ?? [])].some((term) => term.trim().toLocaleLowerCase() === typed) ? [index] : []))
    : [];
  if (exact.length > 0) return exact.find((index) => !options[index]!.disabled) ?? -1;
  return options.findIndex((option) => !option.disabled);
}

interface ViewProps extends CommonProps {
  open: boolean;
  setOpen: (open: boolean) => void;
  query: string;
  setQuery: (query: string) => void;
  options: readonly SearchableSelectOption[];
  selectedOption: SearchableSelectOption | undefined;
  state: "loading" | "error" | "ready";
  searching?: boolean;
  /** The rows do not answer what is typed yet: Enter waits for the ones that do. */
  outdated?: boolean;
  hasMore?: boolean;
  loadingMore?: boolean;
  pageFailed?: boolean;
  onLoadMore?: () => void;
  onRetry?: () => void;
  hidden?: { shown: number; total: number };
  /** False hides the search box (a short fixed list); the input stays for keyboard use. */
  showSearch?: boolean;
}

function ComboboxView({
  value,
  onValueChange,
  placeholder,
  searchPlaceholder,
  emptyMessage,
  emptyAction,
  disabled = false,
  required = false,
  id,
  ariaLabel,
  "aria-describedby": describedBy,
  "aria-invalid": invalid,
  triggerClassName,
  clearable = false,
  selectedLabel,
  busy = false,
  triggerRef,
  onBlur,
  onFocus,
  onOpenChange,
  open,
  setOpen,
  query,
  setQuery,
  options,
  selectedOption,
  state,
  searching = false,
  outdated = false,
  hasMore = false,
  loadingMore = false,
  pageFailed = false,
  onLoadMore,
  onRetry,
  hidden,
  showSearch = true,
}: ViewProps) {
  const t = useMessages(comboboxMessages);
  // The row the arrows or the mouse chose; null: the one the typed text means.
  const [activeIndex, setActiveIndex] = React.useState<number | null>(null);
  // Enter pressed before the results of the typed text arrived (a scanner always is).
  const [enterHeld, setEnterHeld] = React.useState(false);
  // The last pick, so the field shows it before the caller re-renders with a label.
  const [picked, setPicked] = React.useState<SearchableSelectOption | null>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const listRef = React.useRef<HTMLDivElement>(null);
  const listId = React.useId();
  const optionId = (index: number) => `${listId}-option-${index}`;

  const label = selectedOption?.label
    ?? (picked && picked.value === value ? picked.label : undefined)
    ?? (value ? selectedLabel : undefined);
  const selectable = options.flatMap((option, index) => (option.disabled ? [] : [index]));
  const meant = meantIndex(options, query);
  const safeActive = activeIndex !== null && selectable.includes(activeIndex) ? activeIndex : meant;
  const activeOption = safeActive >= 0 ? options[safeActive] : undefined;
  const canClear = clearable && Boolean(value) && !disabled;

  const changeOpen = (next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
    setActiveIndex(null);
    setEnterHeld(false);
    if (!next) setQuery("");
  };

  function select(option: SearchableSelectOption) {
    if (option.disabled) return;
    setPicked(option);
    if (option.value !== value) onValueChange(option.value, option);
    changeOpen(false);
  }

  const answerHeldEnter = React.useEffectEvent(() => {
    setEnterHeld(false);
    const option = options[meant];
    if (option) select(option);
  });
  React.useEffect(() => {
    if (enterHeld && !outdated) answerHeldEnter();
  }, [enterHeld, outdated]);

  function moveTo(index: number) {
    setActiveIndex(index);
    requestAnimationFrame(() => {
      const list = listRef.current;
      const option = document.getElementById(optionId(index));
      if (!list || !option) return;
      const bounds = list.getBoundingClientRect();
      const row = option.getBoundingClientRect();
      if (row.top < bounds.top) list.scrollTop += row.top - bounds.top;
      else if (row.bottom > bounds.bottom) list.scrollTop += row.bottom - bounds.bottom;
    });
  }

  function move(direction: -1 | 1) {
    const position = Math.max(selectable.indexOf(safeActive), 0);
    const next = position + direction;
    if (next >= selectable.length && hasMore && !loadingMore) onLoadMore?.();
    moveTo(selectable[Math.max(0, Math.min(next, selectable.length - 1))] ?? 0);
  }

  // Infinite scroll: the next page loads as the list nears its end.
  const onScroll = (event: React.UIEvent<HTMLDivElement>) => {
    const list = event.currentTarget;
    if (hasMore && !loadingMore && !pageFailed && list.scrollTop + list.clientHeight >= list.scrollHeight - 48) {
      onLoadMore?.();
    }
  };

  let lastGroup: string | undefined;
  const rows = options.map((option, index) => {
    const heading = option.group && option.group !== lastGroup ? option.group : null;
    lastGroup = option.group;
    return (
      <React.Fragment key={option.value}>
        {heading ? (
          <div role="presentation" className="px-2 pb-1 pt-2 text-caption text-muted-foreground">
            {heading}
          </div>
        ) : null}
        <button
          id={optionId(index)}
          type="button"
          role="option"
          tabIndex={-1}
          aria-selected={option.value === value}
          disabled={option.disabled}
          data-active={index === safeActive || undefined}
          onMouseMove={() => {
            if (!enterHeld && !option.disabled && index !== safeActive) setActiveIndex(index);
          }}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => select(option)}
          className="flex min-h-11 w-full items-center gap-2 rounded-md px-2 py-1.5 text-start text-body outline-none data-[active]:bg-accent data-[active]:text-accent-foreground disabled:pointer-events-none disabled:opacity-50 sm:pointer-fine:min-h-8"
        >
          <Check
            aria-hidden="true"
            data-selected={option.value === value || undefined}
            className="size-3.5 shrink-0 opacity-0 data-[selected]:opacity-100"
          />
          {option.picture ? (
            <>
              <span aria-hidden="true">{option.picture}</span>
              <span className="min-w-0">
                <span className="block truncate">{option.label}</span>
                {option.description ? <span className="line-clamp-2 text-muted-foreground">{option.description}</span> : null}
              </span>
            </>
          ) : (
            <span className={cn("min-w-0", !option.help && "truncate")}>
              {option.label}
              {option.help ? <span className="block text-muted-foreground">{option.help}</span> : null}
              {option.description ? <span className="text-muted-foreground"> · {option.description}</span> : null}
            </span>
          )}
        </button>
      </React.Fragment>
    );
  });

  return (
    // Modal: the list owns the scroll lock, so the wheel scrolls it even when
    // the field sits in a dialog (whose lock would otherwise swallow it).
    <Popover modal open={open} onOpenChange={changeOpen}>
      <div data-slot="searchable-select" className={cn("relative inline-block max-w-full align-middle", triggerClassName)}>
        <PopoverTrigger asChild>
          <button
            ref={triggerRef}
            onBlur={onBlur}
            onFocus={onFocus}
            id={id}
            type="button"
            role="combobox"
            aria-label={ariaLabel}
            aria-controls={listId}
            aria-expanded={open}
            aria-haspopup="listbox"
            aria-required={required || undefined}
            aria-describedby={describedBy}
            aria-invalid={invalid}
            aria-busy={busy || undefined}
            disabled={disabled}
            className={selectTriggerClassName}
          >
            <span data-placeholder={label ? undefined : ""} title={busy ? undefined : label} className="min-w-0 flex-1 truncate data-[placeholder]:text-muted-foreground">
              {busy ? t("loading") : label ?? placeholder ?? t("placeholder")}
            </span>
            {/* Room for the clear button, which sits just before the chevron. */}
            {canClear ? <span aria-hidden="true" className="size-11 shrink-0 sm:pointer-fine:size-6" /> : null}
            {busy ? (
              <Loader2 aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
            ) : (
              <ChevronsUpDown aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            )}
          </button>
        </PopoverTrigger>
        {canClear ? (
          <button
            type="button"
            aria-label={t("clear", { name: label ?? ariaLabel ?? t("clearSelection") })}
            title={t("clearSelection")}
            onClick={() => {
              setPicked(null);
              onValueChange("", null);
            }}
            className="absolute inset-e-8 top-1/2 flex size-11 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:pointer-fine:size-6"
          >
            <X aria-hidden="true" className="size-3.5" />
          </button>
        ) : null}
      </div>
      <PopoverContent
        data-slot="searchable-select-content"
        align="start"
        side="bottom"
        sideOffset={4}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          // At once, not a frame later: the first letters typed must land here.
          inputRef.current?.focus({ preventScroll: true });
        }}
        className="flex w-(--radix-popover-trigger-width) min-w-60 max-w-(--radix-popover-content-available-width) flex-col overflow-hidden p-0"
      >
        <div className={showSearch ? "flex h-11 shrink-0 items-center gap-2 border-b px-3 sm:pointer-fine:h-9" : "sr-only"}>
          <Search aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            {...searchFieldProps}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(null);
              setEnterHeld(false);
              listRef.current?.scrollTo?.({ top: 0 });
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                move(1);
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                move(-1);
              } else if (event.key === "Home") {
                event.preventDefault();
                moveTo(selectable[0] ?? 0);
              } else if (event.key === "End") {
                event.preventDefault();
                moveTo(selectable.at(-1) ?? 0);
              } else if (event.key === "Enter") {
                event.preventDefault();
                if (outdated) {
                  setActiveIndex(null);
                  setEnterHeld(query.trim() !== "");
                } else if (activeOption) select(activeOption);
              } else if (event.key === "Escape") {
                changeOpen(false);
              }
            }}
            placeholder={searchPlaceholder ?? t("search")}
            role="combobox"
            aria-label={searchPlaceholder ?? t("search")}
            aria-autocomplete="list"
            aria-controls={listId}
            aria-expanded={open}
            aria-activedescendant={activeOption ? optionId(safeActive) : undefined}
            className="h-full min-w-0 flex-1 bg-transparent text-body-lg outline-none placeholder:text-muted-foreground sm:text-body"
          />
          {searching && state === "ready" ? (
            <Loader2 aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
          ) : null}
        </div>
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label={ariaLabel ?? t("options")}
          aria-busy={state === "loading" || searching || undefined}
          data-slot="searchable-select-list"
          onScroll={onScroll}
          // While the first page loads the list keeps its full height. The
          // popover picks its side from its size when it opens: sized to a
          // one-line "Loading…" it stayed below a field near the bottom of a
          // dialog, then capped the arriving rows to the little room there
          // (an unscrollable sliver on phones) instead of opening above.
          className={cn("min-h-0 overflow-y-auto overscroll-contain p-1.5", options.some((option) => Boolean(option.picture)) ? "max-h-96" : "max-h-60", state === "loading" && "h-60")}
        >
          {state === "loading" ? (
            <p role="status" className="flex items-center justify-center gap-2 px-3 py-5 text-body text-muted-foreground">
              <Loader2 aria-hidden="true" className="size-4 animate-spin" />
              {t("loading")}
            </p>
          ) : state === "error" ? (
            <div role="alert" className="space-y-2 px-3 py-4 text-center text-body text-muted-foreground">
              <p>{t("loadFailed")}</p>
              <button type="button" onClick={onRetry} className="text-link hover:underline focus-visible:underline focus-visible:outline-none">
                {t("retry")}
              </button>
            </div>
          ) : options.length === 0 ? (
            <div className="px-3 py-5 text-center">
              <p className="text-body text-muted-foreground">{emptyMessage ?? t("empty")}</p>
              {emptyAction ? (
                <button
                  type="button"
                  onClick={() => {
                    const typed = query.trim();
                    setOpen(false);
                    emptyAction.onSelect(typed);
                  }}
                  className="mt-2 inline-flex h-11 items-center rounded-md px-3 text-body text-link hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:pointer-fine:h-8"
                >
                  {emptyAction.label(query.trim())}
                </button>
              ) : null}
            </div>
          ) : (
            rows
          )}
          {hidden && hidden.total > hidden.shown ? (
            <p data-slot="searchable-select-overflow-hint" className="border-t px-3 py-2 text-body text-muted-foreground">
              {t("showing", { shown: hidden.shown, total: hidden.total })}
            </p>
          ) : null}
        </div>
        {state === "ready" && (hasMore || pageFailed) ? (
          <div data-slot="searchable-select-footer" className="flex shrink-0 items-center justify-center border-t p-1.5">
            <button
              type="button"
              disabled={loadingMore}
              onClick={onLoadMore}
              className="flex h-11 items-center gap-2 rounded-md px-3 text-body text-link hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 sm:pointer-fine:h-8"
            >
              {loadingMore ? <Loader2 aria-hidden="true" className="size-3.5 animate-spin" /> : null}
              {pageFailed && !loadingMore ? t("retry") : t("loadMore")}
            </button>
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

// Draws an app's declarative UI document (packages/shared/src/plugins/ui.ts)
// with the dashboard's own components. No app code runs here and nothing an
// app sends is ever HTML: every string becomes a React text node. Links go
// only to this app's pages and files, Scalius resource pages or https sites (a new
// tab); buttons and forms call only routes the app declared.
//
// One tree can sit in three places: an app page (the root `page` draws the
// page header), a resource card or home widget, or an action's answer in a
// dialog. Inside a card, the app's own `card` nodes become sections, so a
// card is never drawn inside a card.
import { createContext, Fragment, useContext, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { toast } from "~/lib/toast";
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, CircleAlert, CircleCheck, Download, ExternalLink, Info, Search, TriangleAlert, type LucideIcon } from "lucide-react";
import {
  pluginUiRouteActions,
  type PluginUiButton,
  type PluginUiCell,
  type PluginUiCondition,
  type PluginUiDocument,
  type PluginUiInput,
  type PluginUiJson,
  type PluginUiNode,
  type PluginUiRichPiece,
  type PluginUiRouteAction,
  type PluginUiTarget,
  type PluginUiTone,
} from "@scalius/shared/plugins/ui";
import { isPluginHostAllowed } from "@scalius/shared/plugins/manifest-patterns";
import {
  initialInputDraft,
  pluginUiConditionHolds,
  pluginUiFormInputs,
  pluginUiFormSubmission,
  pluginUiSubmissionHosts,
  type PluginUiInputDraft,
  type PluginUiInputProblem,
} from "@scalius/shared/plugins/ui-form";
import { PageHeader } from "~/components/admin/resource/PageHeader";
import { ConfirmDialog } from "~/components/admin/shared/ConfirmDialog";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge, type BadgeVariant } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card";
import { Checkbox } from "~/components/ui/checkbox";
import { DateInput } from "~/components/ui/date-input";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { Field, FieldSet } from "~/components/ui/field";
import { NumberInput } from "~/components/ui/number-input";
import { Progress } from "~/components/ui/progress";
import { SEARCH_MIN_OPTIONS, SearchableSelect } from "~/components/ui/searchable-select";
import { Separator } from "~/components/ui/separator";
import { Skeleton } from "~/components/ui/skeleton";
import { LazyPart } from "~/components/admin/states/loading-sign";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "~/components/ui/table";
import { Textarea } from "~/components/ui/textarea";
import { formatDateTime, formatNumber, getLocale, useLocale, useMessages } from "~/i18n";
import { formatList } from "@scalius/shared/locale-words";
import { allowMerchantHost } from "~/lib/api-mutations/apps";
import { queryKeys } from "~/lib/query-keys";
import { AdminApiResponseError } from "~/lib/admin-api-error";
import { uploadAppFile } from "~/lib/app-route";
import { lazy } from "~/lib/lazy";
import { formatFileSize } from "~/components/admin/media-manager/utils/formatters";
import { appUiMessages } from "~/i18n/app-ui";
import { fieldMessages } from "~/i18n/field";
import { actionProblem, appErrorMessage, hasActionEffect, openTarget, runAppRoute, saveAppFile, showActionToast } from "./run-action";
import { usePermissions } from "~/contexts/PermissionContext";
import { canUseApp, targetLocation, type AppSurfaces } from "./surfaces";
import { ColorFieldControl, MoneyFieldControl, MultiSelectControl, ResourcePickerControl } from "./app-form-controls";
import { columnFilterValues, nextSort, tableRows, type TableFilters, type TableSort } from "./app-table";
import { useAppMoney } from "./app-money";

/** The chart's drawing loads only when a tree holds a chart. */
const AppChart = lazy(() => import("./AppChart").then((module) => ({ default: module.AppChart })));

/** What the surface around a tree offers it. */
export interface PluginUiHost {
  app: AppSurfaces;
  /** A resource card's record: every action inside it also sends `{ resource, ids: [id] }`. */
  resource?: { target: string; id: string } | null;
  /** Requests the surface again (an action's `refresh`). */
  refresh?: () => void;
  /** Shows another tree in place of this one (an action's `ui`). */
  replace?: (document: PluginUiDocument) => void;
  /** Table pagination through the surface; `back` returns to the page before (null on the first). */
  paginate?: { go: (cursor: string) => void; back: (() => void) | null } | null;
}

const HostContext = createContext<PluginUiHost | null>(null);
/** True inside a card (a resource card, a widget, or the app's own card node). */
const InCardContext = createContext(false);

function useHost(): PluginUiHost {
  const host = useContext(HostContext);
  if (!host) throw new Error("PluginUiRenderer host is missing.");
  return host;
}

const BADGE_VARIANT: Record<PluginUiTone, BadgeVariant> = {
  neutral: "secondary",
  info: "info",
  success: "success",
  warning: "warning",
  critical: "destructive",
};

const BANNER: Record<PluginUiTone, { variant: "default" | "info" | "success" | "warning" | "destructive"; icon: LucideIcon }> = {
  neutral: { variant: "default", icon: Info },
  info: { variant: "info", icon: Info },
  success: { variant: "success", icon: CircleCheck },
  warning: { variant: "warning", icon: TriangleAlert },
  critical: { variant: "destructive", icon: CircleAlert },
};

const TEXT_TONE: Record<PluginUiTone, string> = {
  neutral: "text-muted-foreground",
  info: "text-info",
  success: "text-success",
  warning: "text-warning",
  critical: "text-critical",
};

const BUTTON_VARIANT = { primary: "default", secondary: "outline", critical: "destructive" } as const;

const STACK_GAP = { sm: "space-y-2", md: "space-y-4", lg: "space-y-6" } as const;
const ROW_GAP = { sm: "gap-2", md: "gap-3", lg: "gap-6" } as const;
const COLUMNS = {
  1: "grid gap-4",
  2: "grid gap-4 @md:grid-cols-2",
  3: "grid gap-4 @md:grid-cols-2 @3xl:grid-cols-3",
  4: "grid gap-4 @md:grid-cols-2 @3xl:grid-cols-4",
} as const;

// ── Formatting ────────────────────────────────────────────────────────────

/** An ISO date (`2026-10-02`, shown as that calendar day) or date-time (shown in store time). */
function formatAppDate(value: string): string {
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const date = new Date(dateOnly ? `${value}T00:00:00Z` : value);
  if (Number.isNaN(date.getTime())) return value;
  return dateOnly
    ? formatDateTime(date, { dateStyle: "medium", timeZone: "UTC" })
    : formatDateTime(date, { dateStyle: "medium", timeStyle: "short" });
}

function usePlainValue() {
  const t = useMessages(appUiMessages);
  return (value: string | number | boolean | null): string => {
    if (value === null) return "—";
    if (typeof value === "boolean") return t(value ? "yes" : "no");
    if (typeof value === "number") return formatNumber(value);
    return value;
  };
}

// ── Links and actions ─────────────────────────────────────────────────────

function PluginLink({ to, className, children }: { to: PluginUiTarget; className?: string; children: ReactNode }) {
  const host = useHost();
  const t = useMessages(appUiMessages);
  const location = targetLocation(host.app, to);
  if (!location) return <span className={className}>{children}</span>;
  if (location.kind === "file") {
    return (
      <button type="button" className={className} onClick={() => void saveAppFile(host.app.id, location.file)}>
        {children}
        <Download aria-hidden="true" className="ms-1 inline size-3.5" />
      </button>
    );
  }
  if (location.kind === "external") {
    return (
      <a href={location.href} target="_blank" rel="noopener noreferrer" className={className}>
        {children}
        <ExternalLink aria-hidden="true" className="ms-1 inline size-3.5" />
        <span className="sr-only"> {t("opensInNewTab")}</span>
      </a>
    );
  }
  return (
    <Link to={location.to} search={location.search} className={className}>
      {children}
    </Link>
  );
}

type SendOutcome = { error?: string; errors?: Record<string, string> };

/** Sends one route action from this tree and applies the answer (toast, refresh, navigate, replacement tree). */
function useSendAction() {
  const host = useHost();
  const t = useMessages(appUiMessages);
  const navigate = useNavigate();
  return async (action: PluginUiRouteAction, values?: Record<string, PluginUiJson>): Promise<SendOutcome> => {
    // The dashboard's own keys win over anything the app put in `body`.
    const body: Record<string, unknown> = { ...(action.body ?? {}) };
    if (values) body.values = values;
    if (host.resource) {
      body.target = host.resource.target;
      body.ids = [host.resource.id];
    }
    let outcome;
    try {
      outcome = await runAppRoute(host.app, action, body);
    } catch (error) {
      return { error: appErrorMessage(error) };
    }
    const { ok, result } = outcome;
    const problem = actionProblem(outcome);
    if (problem) return { error: t(problem) };
    showActionToast(result, ok);
    if (ok && !hasActionEffect(result)) toast.success(t("actionSent"));
    if (result.ui) host.replace?.(result.ui as PluginUiDocument);
    else if (result.refresh) host.refresh?.();
    if (result.navigate) openTarget(navigate as (options: { to: string; search?: Record<string, string> }) => unknown, host.app, result.navigate);
    return result.errors ? { errors: result.errors } : {};
  };
}

function ActionButton({ node, size }: { node: PluginUiButton & { action: PluginUiRouteAction }; size?: "sm" }) {
  const t = useMessages(appUiMessages);
  const canUse = canUseApp(usePermissions(), useHost().app.id);
  const send = useSendAction();
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setError(null);
    setPending(true);
    try {
      const outcome = await send(node.action);
      const message = outcome.error ?? (outcome.errors ? Object.values(outcome.errors).join(" ") : null);
      if (message) setError(message);
    } finally {
      setPending(false);
    }
  };
  return (
    <span className="inline-flex max-w-full flex-col items-start gap-1">
      <Button
        type="button"
        variant={BUTTON_VARIANT[node.tone ?? "secondary"]}
        size={size}
        disabled={node.disabled || !canUse}
        loading={pending}
        onClick={() => (node.confirm ? setConfirming(true) : void run())}
      >
        {node.label}
      </Button>
      {error ? <span role="alert" className="text-body text-destructive">{error}</span> : null}
      <ConfirmDialog
        open={confirming && Boolean(node.confirm)}
        onOpenChange={setConfirming}
        title={node.confirm?.title ?? node.label}
        description={node.confirm?.text ?? ""}
        confirmLabel={node.confirm?.confirmLabel ?? node.label}
        cancelLabel={t("cancel")}
        variant={node.confirm?.destructive ? "destructive" : "default"}
        onConfirm={() => void run()}
      />
    </span>
  );
}

function PluginButton({ node, size }: { node: PluginUiButton; size?: "sm" }) {
  const variant = BUTTON_VARIANT[node.tone ?? "secondary"];
  const { action } = node;
  if (action.kind === "route") return <ActionButton node={{ ...node, action }} size={size} />;
  if (action.kind !== "navigate" || node.disabled) {
    return <Button type="button" variant={variant} size={size} disabled>{node.label}</Button>;
  }
  return (
    <Button variant={variant} size={size} asChild>
      <PluginLink to={action.to}>{node.label}</PluginLink>
    </Button>
  );
}

function ButtonRow({ buttons, size }: { buttons?: PluginUiButton[]; size?: "sm" }) {
  if (!buttons?.length) return null;
  return (
    <div className="flex flex-wrap items-start gap-2">
      {buttons.map((button, index) => <PluginButton key={index} node={button} size={size} />)}
    </div>
  );
}

/**
 * Children with a key each: its type and its place among those of that type.
 * A banner or a progress that comes or goes when the document is read again
 * leaves the form after it, and what is typed in it, in place.
 */
function keyed(nodes: readonly PluginUiNode[]): Array<[string, PluginUiNode]> {
  const seen = new Map<string, number>();
  return nodes.map((node) => {
    const place = seen.get(node.type) ?? 0;
    seen.set(node.type, place + 1);
    return [`${node.type}:${place}`, node];
  });
}

// ── Forms ─────────────────────────────────────────────────────────────────

interface FormState {
  /** The admin route the form posts to (a file field uploads for it). */
  route: string;
  values: Record<string, PluginUiInputDraft>;
  setValue: (name: string, value: PluginUiInputDraft) => void;
  /** Inputs a `visibleWhen` hides: not drawn, not checked, not sent. */
  hidden: ReadonlySet<string>;
  /** Whether a section's `visibleWhen` holds for what the form would send now. */
  holds: (condition: PluginUiCondition) => boolean;
  /** A file field is uploading: the form waits for it before it sends. */
  setBusy: (name: string, busy: boolean) => void;
  /** A file field's own message (a refused or failed upload), until the field changes. */
  setFieldError: (name: string, message: string | null) => void;
  errorOf: (name: string) => string | null;
  idOf: (name: string) => string;
  disabled: boolean;
  submit: () => void;
}

const FormContext = createContext<FormState | null>(null);

/** A check's words, its dates and money written the dashboard's way. */
function useProblemText() {
  const t = useMessages(appUiMessages);
  const money = useAppMoney();
  return (problem: PluginUiInputProblem, input: PluginUiInput): string => {
    const currency = input.type === "money-field" ? input.currency ?? money.storeCurrency : money.storeCurrency;
    const shown = (value: string | number) => (problem.kind === "date" ? formatAppDate(String(value)) : problem.kind === "money" ? money.format(Number(value), currency) : value);
    const vars = problem.vars ? Object.fromEntries(Object.entries(problem.vars).map(([key, value]) => [key, shown(value)])) : undefined;
    return t(problem.code, vars);
  };
}

function FormNode({ node }: { node: Extract<PluginUiNode, { type: "form" }> }) {
  const t = useMessages(appUiMessages);
  const canUse = canUseApp(usePermissions(), useHost().app.id);
  const send = useSendAction();
  const problemText = useProblemText();
  const { storeCurrency } = useAppMoney();
  const formId = useId();
  const entries = useMemo(() => pluginUiFormInputs(node.children), [node.children]);
  const inputs = useMemo(() => entries.map((entry) => entry.input), [entries]);
  // Only what staff changed: every other field follows the app's document when it is read again under them.
  const [drafts, setDrafts] = useState<Record<string, PluginUiInputDraft>>({});
  const values = useMemo(() => Object.fromEntries(inputs.map((input) => [input.name, drafts[input.name] === undefined ? initialInputDraft(input) : drafts[input.name]!])), [inputs, drafts]);
  // The app's own messages (on the tree, or from the last answer) stay until the field is edited.
  const [appErrors, setAppErrors] = useState<Record<string, string>>(() =>
    Object.fromEntries(inputs.flatMap((input) => (input.error ? [[input.name, input.error]] : []))));
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const { app } = useHost();
  const { isSuperAdmin } = usePermissions();
  const queryClient = useQueryClient();
  // Hosts the owner is asked about now, and those they agreed to since the page was read.
  const [asking, setAsking] = useState<string[]>([]);
  const [allowed, setAllowed] = useState<string[]>([]);
  const [busy, setBusyNames] = useState<ReadonlySet<string>>(() => new Set());
  // What the form would send now: the inputs a `visibleWhen` shows, checked; the hidden ones neither (ui-form.ts).
  const submission = useMemo(() => pluginUiFormSubmission(entries, values, storeCurrency), [entries, values, storeCurrency]);
  const problems = submission.problems;
  const hidden = useMemo(() => new Set(submission.hidden), [submission]);
  const idOf = (name: string) => `${formId}-${name}`;
  const focus = (name: string) => document.getElementById(idOf(name))?.focus();

  const deliver = async () => {
    setPending(true);
    setFormError(null);
    try {
      const outcome = await send(node.action, submission.values);
      if (outcome.error) setFormError(outcome.error);
      if (outcome.errors) {
        const names = new Set(inputs.filter((input) => !hidden.has(input.name)).map((input) => input.name));
        const onFields = Object.fromEntries(Object.entries(outcome.errors).filter(([name]) => names.has(name)));
        const elsewhere = Object.entries(outcome.errors).filter(([name]) => !names.has(name)).map(([, message]) => message);
        setAppErrors(onFields);
        if (elsewhere.length > 0) setFormError(elsewhere.join(" "));
        const first = inputs.find((input) => input.name in onFields);
        if (first) focus(first.name);
      }
    } finally {
      setPending(false);
    }
  };

  /** Sends the form, once the owner has agreed to every host it names: asked here, by the store, never by the app. */
  const proceed = () => {
    const fresh = pluginUiSubmissionHosts(entries, submission).filter((host) => !allowed.includes(host) && !app.merchantHosts?.includes(host));
    if (fresh.length === 0) void deliver();
    else if (isSuperAdmin) setAsking(fresh);
    else setFormError(t("hostAskOwner", { app: app.name, hosts: formatList(fresh, getLocale()) }));
  };
  const agree = async () => {
    const hosts = asking;
    setPending(true);
    try {
      for (const host of hosts) await allowMerchantHost(app.id, `https://${host}/`);
      setAllowed((current) => [...current, ...hosts]);
      void queryClient.invalidateQueries({ queryKey: queryKeys.apps.surfaces() });
    } catch (error) {
      setPending(false);
      setFormError(error instanceof AdminApiResponseError ? error.message : t("hostNotAllowed"));
      return;
    }
    await deliver();
  };

  const submit = () => {
    if (pending || !canUse) return;
    if (busy.size > 0) {
      setFormError(t("fileStillUploading"));
      return;
    }
    setSubmitted(true);
    const first = inputs.find((input) => problems[input.name]);
    if (first) {
      focus(first.name);
      return;
    }
    if (node.confirm) setConfirming(true);
    else proceed();
  };

  const state: FormState = {
    route: node.action.route,
    values,
    hidden,
    holds: (condition) => pluginUiConditionHolds(condition, submission.values),
    setValue: (name, value) => {
      setDrafts((current) => ({ ...current, [name]: value }));
      setAppErrors((current) => {
        if (!(name in current)) return current;
        const next = { ...current };
        delete next[name];
        return next;
      });
    },
    setBusy: (name, isBusy) => {
      setBusyNames((current) => {
        if (current.has(name) === isBusy) return current;
        const next = new Set(current);
        if (isBusy) next.add(name);
        else next.delete(name);
        return next;
      });
      if (!isBusy) setFormError(null);
    },
    setFieldError: (name, message) => setAppErrors((current) => {
      const next = { ...current };
      if (message === null) delete next[name];
      else next[name] = message;
      return next;
    }),
    errorOf: (name) => {
      if (hidden.has(name)) return null;
      const input = inputs.find((entry) => entry.name === name);
      return appErrors[name] ?? (submitted && problems[name] && input ? problemText(problems[name], input) : null);
    },
    idOf,
    disabled: pending || !canUse,
    submit,
  };
  const invalid = submitted && Object.keys(problems).length > 0;

  return (
    <FormContext.Provider value={state}>
      <div role="form" aria-label={node.submitLabel} className="space-y-4">
        {keyed(node.children).map(([key, child]) => <Node key={key} node={child} />)}
        <div aria-live="polite">
          {invalid ? <p className="text-body text-destructive">{t("fixFields")}</p> : null}
          {formError ? <p role="alert" className="text-body text-destructive">{formError}</p> : null}
        </div>
        <Button type="button" onClick={submit} loading={pending} disabled={!canUse}>
          {node.submitLabel}
        </Button>
      </div>
      <ConfirmDialog
        open={confirming && Boolean(node.confirm)}
        onOpenChange={setConfirming}
        title={node.confirm?.title ?? node.submitLabel}
        description={node.confirm?.text ?? ""}
        confirmLabel={node.confirm?.confirmLabel ?? node.submitLabel}
        cancelLabel={t("cancel")}
        variant={node.confirm?.destructive ? "destructive" : "default"}
        onConfirm={proceed}
      />
      <ConfirmDialog
        open={asking.length > 0}
        onOpenChange={(open) => {
          if (!open) setAsking([]);
        }}
        title={t("hostTitle", { app: app.name, hosts: formatList(asking, getLocale()) })}
        description={t("hostBody", { app: app.name })}
        confirmLabel={t("hostAllow")}
        cancelLabel={t("cancel")}
        onConfirm={() => void agree()}
      />
    </FormContext.Provider>
  );
}

function InputNode({ node }: { node: PluginUiInput }) {
  const form = useContext(FormContext);
  const t = useMessages(appUiMessages);
  const tField = useMessages(fieldMessages);
  if (!form || form.hidden.has(node.name)) return null;
  const id = form.idOf(node.name);
  const noteId = `${id}-note`;
  const error = form.errorOf(node.name);
  const describedBy = error || node.help ? noteId : undefined;
  const disabled = form.disabled || node.disabled === true;
  const value = form.values[node.name] ?? null;
  const set = (next: PluginUiInputDraft) => form.setValue(node.name, next);
  const field = {
    id,
    disabled,
    "aria-invalid": error ? true : undefined,
    "aria-describedby": describedBy,
    "aria-required": node.required ? true : undefined,
  } as const;
  // Enter in a one-line field sends this form, never the page's own form around it.
  const onEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    form.submit();
  };
  const note = error ? (
    <p id={noteId} className="text-body text-destructive">{error}</p>
  ) : node.help ? (
    <p id={noteId} className="text-body text-muted-foreground">{node.help}</p>
  ) : null;

  if (node.type === "checkbox") {
    return (
      <div className="space-y-1">
        <div className="flex min-h-11 items-center gap-3 sm:pointer-fine:min-h-8">
          <Checkbox {...field} checked={value === true} onCheckedChange={(checked) => set(checked === true)} />
          <Label htmlFor={id}>{node.label}</Label>
        </div>
        {note}
      </div>
    );
  }

  // A short list of ticks is a group of choices, named as one (DESIGN.md "FieldSet").
  if (node.type === "multi-select" && node.options.length < SEARCH_MIN_OPTIONS) {
    return (
      <FieldSet label={node.required ? node.label : <>{node.label}<span className="font-normal text-muted-foreground"> {tField("optional")}</span></>} help={node.help} error={error}>
        <MultiSelectControl node={node} value={value} set={set} field={field} />
      </FieldSet>
    );
  }

  let control: ReactNode;
  switch (node.type) {
    case "multi-select":
      control = <MultiSelectControl node={node} value={value} set={set} field={field} />;
      break;
    case "money-field":
      control = <MoneyFieldControl node={node} value={value} set={set} field={field} report={(message) => form.setFieldError(node.name, message)} />;
      break;
    case "color-field":
      control = <ColorFieldControl node={node} value={value} set={set} field={field} />;
      break;
    case "resource-picker":
      control = <ResourcePickerControl node={node} value={value} set={set} field={field} />;
      break;
    case "file-field":
      control = <FileFieldControl node={node} form={form} field={field} />;
      break;
    case "text-field":
      control = (
        <Input
          {...field}
          type={node.format && node.format !== "text" ? node.format : "text"}
          value={typeof value === "string" ? value : ""}
          placeholder={node.placeholder}
          maxLength={node.maxLength}
          autoComplete="off"
          onKeyDown={onEnter}
          onChange={(event) => set(event.target.value)}
        />
      );
      break;
    case "host-field":
      control = (
        <Input
          {...field}
          type="url"
          value={typeof value === "string" ? value : ""}
          placeholder={node.placeholder ?? "https://"}
          maxLength={2000}
          autoComplete="off"
          onKeyDown={onEnter}
          onChange={(event) => set(event.target.value)}
        />
      );
      break;
    case "textarea":
      control = (
        <Textarea
          {...field}
          rows={node.rows ?? 3}
          value={typeof value === "string" ? value : ""}
          placeholder={node.placeholder}
          maxLength={node.maxLength}
          onChange={(event) => set(event.target.value)}
        />
      );
      break;
    case "number-field":
      control = (
        <NumberInput
          {...field}
          integer={node.integer}
          value={typeof value === "number" ? value : null}
          onKeyDown={onEnter}
          onValueChange={(next) => set(next)}
        />
      );
      break;
    case "select":
      control = (
        <SearchableSelect
          id={id}
          triggerClassName="w-full"
          disabled={disabled}
          required={node.required}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          clearable={!node.required}
          placeholder={node.placeholder ?? t("choose")}
          value={typeof value === "string" ? value : ""}
          options={node.options.map((option) => ({ value: option.value, label: option.label }))}
          onValueChange={(next) => set(next === "" ? null : next)}
        />
      );
      break;
    case "date-field":
      control = (
        <DateInput
          id={field.id}
          disabled={field.disabled}
          aria-invalid={field["aria-invalid"]}
          aria-describedby={field["aria-describedby"]}
          min={node.min}
          max={node.max}
          value={typeof value === "string" ? value : ""}
          onValueChange={(next) => set(next === "" ? null : next)}
        />
      );
      break;
  }
  return (
    <Field id={id} label={node.label} optional={!node.required} help={node.help} error={error} noteId={noteId}>
      {control}
    </Field>
  );
}

/**
 * A file field: the chosen file goes to the platform at once (typed from its
 * bytes and kept privately for the app), and the form sends its upload id.
 * The form waits while it uploads; a refused file shows why on the field.
 */
function FileFieldControl({ node, form, field }: {
  node: Extract<PluginUiInput, { type: "file-field" }>;
  form: FormState;
  field: { id: string; disabled: boolean; "aria-invalid"?: true; "aria-describedby"?: string; "aria-required"?: true };
}) {
  const host = useHost();
  const t = useMessages(appUiMessages);
  const inputRef = useRef<HTMLInputElement>(null);
  const [chosen, setChosen] = useState<{ name: string; size: number } | null>(null);
  const [uploading, setUploading] = useState<string | null>(null);

  const choose = async (file: File | undefined) => {
    if (!file) return;
    form.setValue(node.name, null);
    setChosen(null);
    if (node.maxBytes !== undefined && file.size > node.maxBytes) {
      form.setFieldError(node.name, t("fileTooLarge", { max: formatFileSize(node.maxBytes) }));
      return;
    }
    setUploading(file.name);
    form.setBusy(node.name, true);
    try {
      const upload = await uploadAppFile(host.app.id, form.route, file);
      setChosen({ name: upload.filename, size: upload.sizeBytes });
      form.setValue(node.name, upload.id);
    } catch (error) {
      const refused = error instanceof AdminApiResponseError ? error : null;
      const max = (refused?.details as { maxBytes?: unknown } | undefined)?.maxBytes;
      let message = refused && refused.message.trim() !== "" ? refused.message : t("fileUploadFailed");
      if (refused?.code === "upload_type_not_accepted") message = t("fileNotCsv");
      else if (refused?.code === "upload_too_large" && typeof max === "number") message = t("fileTooLarge", { max: formatFileSize(max) });
      form.setFieldError(node.name, message);
    } finally {
      setUploading(null);
      form.setBusy(node.name, false);
    }
  };

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <input
        ref={inputRef}
        type="file"
        accept=".csv,.tsv,.txt,text/csv,text/plain"
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        disabled={field.disabled || uploading !== null}
        onChange={(event) => {
          void choose(event.target.files?.[0]);
          event.target.value = "";
        }}
      />
      <Button
        type="button"
        variant="outline"
        id={field.id}
        aria-invalid={field["aria-invalid"]}
        aria-describedby={field["aria-describedby"]}
        loading={uploading !== null}
        disabled={field.disabled}
        onClick={() => inputRef.current?.click()}
      >
        {chosen ? t("replaceFile") : t("chooseFile")}
      </Button>
      <p className="min-w-0 truncate text-body" aria-live="polite">
        {uploading !== null
          ? <span className="text-muted-foreground">{t("uploadingFile", { name: uploading })}</span>
          : chosen
            ? <>{chosen.name} <span className="text-muted-foreground">({formatFileSize(chosen.size)})</span></>
            : <span className="text-muted-foreground">{t("noFileChosen")}</span>}
      </p>
    </div>
  );
}

// ── Content ───────────────────────────────────────────────────────────────

function Children({ nodes, className = "space-y-4" }: { nodes: readonly PluginUiNode[]; className?: string }) {
  return <div className={className}>{keyed(nodes).map(([key, child]) => <Node key={key} node={child} />)}</div>;
}

function Heading({ text, level }: { text: string; level: 2 | 3 | 4 }) {
  if (level === 2) return <h2 className="text-heading-md">{text}</h2>;
  if (level === 3) return <h3 className="text-heading-sm">{text}</h3>;
  return <h4 className="text-body font-medium">{text}</h4>;
}

function TitleBlock({ title, description, inCard }: { title?: string; description?: string; inCard: boolean }) {
  if (!title && !description) return null;
  return (
    <div className="min-w-0 space-y-1">
      {title ? <Heading text={title} level={inCard ? 3 : 2} /> : null}
      {description ? <p className="whitespace-pre-wrap break-words text-body text-muted-foreground">{description}</p> : null}
    </div>
  );
}

function SectionNode({ node }: { node: Extract<PluginUiNode, { type: "section" }> }) {
  const inCard = useContext(InCardContext);
  const form = useContext(FormContext);
  if (node.visibleWhen && form && !form.holds(node.visibleWhen)) return null;
  return (
    <section className="space-y-3">
      <TitleBlock title={node.title} description={node.description} inCard={inCard} />
      <Children nodes={node.children} />
    </section>
  );
}

function CardNode({ node }: { node: Extract<PluginUiNode, { type: "card" }> }) {
  const inCard = useContext(InCardContext);
  const hasHeader = Boolean(node.title || node.description || node.actions?.length);
  if (inCard) {
    // Never a card inside a card: the app's card becomes a section of this one.
    return (
      <section className="space-y-3 border-t pt-4 first:border-t-0 first:pt-0">
        {hasHeader ? (
          <div className="flex flex-wrap items-start justify-between gap-2">
            <TitleBlock title={node.title} description={node.description} inCard />
            <ButtonRow buttons={node.actions} size="sm" />
          </div>
        ) : null}
        <Children nodes={node.children} />
      </section>
    );
  }
  return (
    <Card>
      {hasHeader ? (
        <CardHeader className="flex-row flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 space-y-1">
            {node.title ? <CardTitle>{node.title}</CardTitle> : null}
            {node.description ? <CardDescription>{node.description}</CardDescription> : null}
          </div>
          <ButtonRow buttons={node.actions} size="sm" />
        </CardHeader>
      ) : null}
      <CardContent className={hasHeader ? "space-y-4" : "space-y-4 pt-4"}>
        <InCardContext.Provider value>
          <Children nodes={node.children} />
        </InCardContext.Provider>
      </CardContent>
    </Card>
  );
}

function TextNode({ node }: { node: Extract<PluginUiNode, { type: "text" }> }) {
  const tone = node.tone ? TEXT_TONE[node.tone] : "";
  const emphasis = node.emphasis === "strong" ? "font-medium" : node.emphasis === "mono" ? "font-mono" : "";
  // A sentence's links are inside its running text, so they keep their underline (C8), their words isolated from its direction.
  const words = typeof node.text === "string" ? node.text : node.text.map((span, index) => (span.to
    ? <PluginLink key={index} to={span.to} className="text-link underline underline-offset-2 [unicode-bidi:isolate]">{span.text}</PluginLink>
    : <Fragment key={index}>{span.text}</Fragment>));
  return <p className={`whitespace-pre-wrap break-words text-body ${tone} ${emphasis}`.trim()}>{words}</p>;
}

function BannerNode({ node }: { node: Extract<PluginUiNode, { type: "banner" }> }) {
  const { variant, icon: Icon } = BANNER[node.tone];
  return (
    <Alert variant={variant}>
      <Icon aria-hidden="true" />
      {node.title ? <AlertTitle>{node.title}</AlertTitle> : null}
      {node.text ? <AlertDescription><p className="whitespace-pre-wrap break-words">{node.text}</p></AlertDescription> : null}
      {node.actions?.length ? <div className="pt-2"><ButtonRow buttons={node.actions} size="sm" /></div> : null}
    </Alert>
  );
}

function KeyValueNode({ node }: { node: Extract<PluginUiNode, { type: "key-value" }> }) {
  const plain = usePlainValue();
  return (
    <dl className="space-y-2">
      {node.items.map((item, index) => (
        <div key={index} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 text-body">
          <dt className="text-muted-foreground">{item.label}</dt>
          <dd className={`min-w-0 break-words ${item.tone ? TEXT_TONE[item.tone] : ""} ${typeof item.value === "number" ? "tabular-nums" : ""}`.trim()}>
            {plain(item.value)}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function StatNode({ node }: { node: Extract<PluginUiNode, { type: "stat" }> }) {
  const inCard = useContext(InCardContext);
  const plain = usePlainValue();
  const body = (
    <div className="space-y-1">
      <p className="text-body text-muted-foreground">{node.label}</p>
      <p className="text-heading-lg font-semibold tabular-nums wrap-anywhere">{plain(node.value)}</p>
      {node.help ? <p className="text-body text-muted-foreground">{node.help}</p> : null}
    </div>
  );
  return inCard ? body : <Card className="p-4">{body}</Card>;
}

/** A long action's progress (a background job): the label, the bar and its percentage. */
function ProgressNode({ node }: { node: Extract<PluginUiNode, { type: "progress" }> }) {
  const labelId = useId();
  const ratio = node.max > 0 ? Math.min(1, Math.max(0, node.value / node.max)) : 0;
  const percent = formatNumber(ratio, { style: "percent", maximumFractionDigits: 0 });
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-3 text-body">
        <p id={labelId} className="min-w-0 break-words">{node.label}</p>
        <p className="shrink-0 tabular-nums text-muted-foreground" aria-hidden="true">{percent}</p>
      </div>
      <Progress value={ratio * 100} aria-labelledby={labelId} aria-valuetext={percent} />
      {node.help ? <p className="text-body text-muted-foreground">{node.help}</p> : null}
    </div>
  );
}

function EmptyBlock({ title, text, action }: { title: string; text?: string; action?: PluginUiButton }) {
  return (
    <div className="flex flex-col items-center gap-1 px-4 py-6 text-center">
      <p className="text-heading-sm">{title}</p>
      {text ? <p className="whitespace-pre-wrap break-words text-body text-muted-foreground">{text}</p> : null}
      {action ? <div className="pt-3"><PluginButton node={action} /></div> : null}
    </div>
  );
}

function EmptyStateNode({ node }: { node: Extract<PluginUiNode, { type: "empty-state" }> }) {
  const inCard = useContext(InCardContext);
  const block = <EmptyBlock title={node.title} text={node.text} action={node.action} />;
  return inCard ? block : <Card>{block}</Card>;
}

function CellView({ cell }: { cell: PluginUiCell | undefined }) {
  const plain = usePlainValue();
  const { format: money } = useAppMoney();
  if (cell === undefined) return null;
  if (cell === null || typeof cell !== "object") return <>{plain(cell)}</>;
  if ("badge" in cell) return <Badge variant={BADGE_VARIANT[cell.tone ?? "neutral"]}>{cell.badge}</Badge>;
  if ("to" in cell) return <PluginLink to={cell.to} className="text-link hover:underline">{cell.text}</PluginLink>;
  if ("amountMinor" in cell) return <span className="tabular-nums">{money(cell.amountMinor, cell.currency)}</span>;
  // One line on a phone too: a date never breaks inside its cell.
  return <time dateTime={cell.date} className="whitespace-nowrap">{formatAppDate(cell.date)}</time>;
}

/** Sorting and filtering of a table's own rows, for its `sortable` and `filterable` columns (app-table.ts). */
function useTableView(node: Extract<PluginUiNode, { type: "table" }>) {
  const locale = useLocale();
  const [sort, setSort] = useState<TableSort>(null);
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<TableFilters>({});
  const rows = useMemo(() => tableRows(node, { sort, query, filters, locale }), [node, sort, query, filters, locale]);
  const searchable = node.columns.some((column) => column.filterable && column.type === "text");
  const valueFilters = node.columns.filter((column) => column.filterable && (column.type === "badge" || column.type === "boolean"));
  const filtering = query.trim() !== "" || Object.keys(filters).length > 0;
  return {
    rows, sort, setSort, query, setQuery, filters, searchable, valueFilters, filtering,
    setFilter: (key: string, value: string) => setFilters((current) => {
      const next = { ...current };
      if (value === "") delete next[key];
      else next[key] = value;
      return next;
    }),
    clear: () => {
      setQuery("");
      setFilters({});
    },
  };
}

/** The search box and value filters above a table with filterable columns, and how many rows show. */
function TableToolbar({ node, view }: { node: Extract<PluginUiNode, { type: "table" }>; view: ReturnType<typeof useTableView> }) {
  const t = useMessages(appUiMessages);
  const id = useId();
  if (!view.searchable && view.valueFilters.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
      {view.searchable ? (
        <div className="min-w-40 flex-1">
          <Input
            id={`${id}-search`}
            type="search"
            value={view.query}
            aria-label={t("searchRows")}
            placeholder={t("searchRows")}
            prefix={<Search className="size-4 text-muted-foreground" />}
            onChange={(event) => view.setQuery(event.target.value)}
          />
        </div>
      ) : null}
      {view.valueFilters.map((column) => (
        <SearchableSelect
          key={column.key}
          triggerClassName="w-auto min-w-36"
          value={view.filters[column.key] ?? ""}
          clearable
          ariaLabel={t("filterBy", { column: column.label })}
          placeholder={column.label}
          options={columnFilterValues(node, column.key).map((value) => ({
            value,
            label: column.type === "boolean" ? t(value === "true" ? "yes" : "no") : value,
          }))}
          onValueChange={(value) => view.setFilter(column.key, value)}
        />
      ))}
      {view.filtering ? <Button type="button" variant="ghost" onClick={view.clear}>{t("clearFilters")}</Button> : null}
      <p className="sr-only" aria-live="polite">{view.filtering ? t("shownRows", { shown: view.rows.length, total: node.rows.length }) : ""}</p>
    </div>
  );
}

function TableNode({ node }: { node: Extract<PluginUiNode, { type: "table" }> }) {
  const host = useHost();
  const t = useMessages(appUiMessages);
  const inCard = useContext(InCardContext);
  const view = useTableView(node);
  const pagination = node.pagination;
  const previous = typeof pagination?.previous === "string" ? pagination.previous : null;
  const next = typeof pagination?.next === "string" ? pagination.next : null;
  // An app that gives no previous cursor still gets Back to the page before.
  const back = previous === null && pagination?.previous === undefined ? host.paginate?.back ?? null : null;
  const total = typeof pagination?.total === "number" ? pagination.total : null;
  const pager = host.paginate && (previous !== null || back || next !== null);

  const table = node.rows.length === 0 ? (
    <EmptyBlock title={node.empty?.title ?? t("emptyTitle")} text={node.empty?.text} />
  ) : view.rows.length === 0 ? (
    <div className="flex flex-col items-center gap-1 px-4 py-6 text-center">
      <p className="text-heading-sm">{t("noMatchingRows")}</p>
      <div className="pt-2"><Button type="button" variant="outline" onClick={view.clear}>{t("clearFilters")}</Button></div>
    </div>
  ) : (
    <Table>
      {node.caption ? <caption className="sr-only">{node.caption}</caption> : null}
      <TableHeader>
        <TableRow>
          {node.columns.map((column) => {
            const numeric = column.align === "end" ? "" : undefined;
            if (!column.sortable || !column.type) return <TableHead key={column.key} data-numeric={numeric}>{column.label}</TableHead>;
            const active = view.sort?.key === column.key ? view.sort.direction : null;
            return (
              <TableHead key={column.key} data-numeric={numeric} aria-sort={active === "asc" ? "ascending" : active === "desc" ? "descending" : "none"}>
                <button
                  type="button"
                  className="inline-flex items-center gap-1 rounded-md hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  aria-label={t("sortBy", { column: column.label })}
                  onClick={() => view.setSort(nextSort(view.sort, column))}
                >
                  {column.label}
                  {active === "asc" ? <ArrowUp className="size-3" aria-hidden /> : active === "desc" ? <ArrowDown className="size-3" aria-hidden /> : null}
                </button>
              </TableHead>
            );
          })}
        </TableRow>
      </TableHeader>
      <TableBody>
        {view.rows.map((row, index) => (
          <TableRow key={row.id ?? index}>
            {node.columns.map((column, columnIndex) => {
              const cell = row.cells[column.key];
              const linkCell = columnIndex === 0 && row.to && !(cell && typeof cell === "object" && "to" in cell);
              return (
                <TableCell key={column.key} data-numeric={column.align === "end" ? "" : undefined}>
                  {linkCell && row.to ? (
                    <PluginLink to={row.to} className="font-medium text-link hover:underline"><CellView cell={cell} /></PluginLink>
                  ) : (
                    <CellView cell={cell} />
                  )}
                </TableCell>
              );
            })}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
  const toolbar = node.rows.length > 0 ? <TableToolbar node={node} view={view} /> : null;

  const footer = pager || total !== null ? (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t px-3 py-2">
      <span className="text-body text-muted-foreground tabular-nums">{total !== null ? t("total", { count: total }) : null}</span>
      {pager ? (
        <div className="flex gap-1">
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label={t("previousPage")}
            title={t("previousPage")}
            disabled={previous === null && !back}
            onClick={() => (previous !== null ? host.paginate?.go(previous) : back?.())}
          >
            <ChevronLeft aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label={t("nextPage")}
            title={t("nextPage")}
            disabled={next === null}
            onClick={() => (next !== null ? host.paginate?.go(next) : undefined)}
          >
            <ChevronRight aria-hidden="true" />
          </Button>
        </div>
      ) : null}
    </div>
  ) : null;

  if (inCard) {
    return (
      <div className="space-y-2">
        {node.caption ? <p aria-hidden="true" className="text-body font-medium">{node.caption}</p> : null}
        <div className="overflow-clip rounded-lg border">
          {toolbar}
          {table}
          {footer}
        </div>
      </div>
    );
  }
  return (
    <Card className="overflow-clip">
      {node.caption ? (
        <CardHeader>
          <CardTitle aria-hidden="true">{node.caption}</CardTitle>
        </CardHeader>
      ) : null}
      {toolbar}
      {table}
      {footer}
    </Card>
  );
}

/** One rich-text piece: its words with their marks, or a link inside the running text (underlined, C8). */
function RichPiece({ piece }: { piece: PluginUiRichPiece }) {
  let words: ReactNode = piece.text;
  if (piece.code) words = <code>{words}</code>;
  if (piece.italic) words = <em>{words}</em>;
  if (piece.bold) words = <strong className="font-medium">{words}</strong>;
  if (piece.to) return <PluginLink to={piece.to} className="text-link underline underline-offset-2 [unicode-bidi:isolate]">{words}</PluginLink>;
  return <>{words}</>;
}

function RichPieces({ pieces }: { pieces: readonly PluginUiRichPiece[] }) {
  return <>{pieces.map((piece, index) => <RichPiece key={index} piece={piece} />)}</>;
}

/** Formatted words, every one a React text node: paragraphs, headings one level under their place, quotes and lists. */
function RichTextNode({ node }: { node: Extract<PluginUiNode, { type: "rich-text" }> }) {
  const inCard = useContext(InCardContext);
  return (
    <div className="space-y-2 break-words text-body">
      {node.blocks.map((block, index) => {
        switch (block.type) {
          case "paragraph":
            return <p key={index} className="whitespace-pre-wrap"><RichPieces pieces={block.content} /></p>;
          case "heading":
            return inCard
              ? <h4 key={index} className="text-body font-medium"><RichPieces pieces={block.content} /></h4>
              : <h3 key={index} className="text-heading-sm"><RichPieces pieces={block.content} /></h3>;
          case "quote":
            return <blockquote key={index} className="whitespace-pre-wrap border-s-2 ps-3 text-muted-foreground"><RichPieces pieces={block.content} /></blockquote>;
          case "list": {
            const items = block.items.map((item, itemIndex) => <li key={itemIndex}><RichPieces pieces={item} /></li>);
            return block.ordered
              ? <ol key={index} className="list-decimal space-y-1 ps-5">{items}</ol>
              : <ul key={index} className="list-disc space-y-1 ps-5">{items}</ul>;
          }
        }
      })}
    </div>
  );
}

/** A chart's values written the dashboard's way: numbers, percentages, or money from minor units. */
function useChartFormat(node: Extract<PluginUiNode, { type: "chart" }>) {
  const { format: money } = useAppMoney();
  return (value: number): string => {
    if (node.format === "money" && node.currency) return money(value, node.currency);
    if (node.format === "percent") return formatNumber(value / 100, { style: "percent", maximumFractionDigits: 1 });
    return formatNumber(value);
  };
}

function ChartNode({ node }: { node: Extract<PluginUiNode, { type: "chart" }> }) {
  const inCard = useContext(InCardContext);
  const format = useChartFormat(node);
  // While its code loads: one block as high as the chart, after 300 ms (L3).
  const chart = (
    <LazyPart fallback={<Skeleton className="h-64 w-full" />}>
      <AppChart node={node} format={format} />
    </LazyPart>
  );
  return inCard ? chart : <Card className="p-4">{chart}</Card>;
}

/**
 * Only from the app's approved hosts or the store's media: an address the app
 * writes may carry what the page knows, and opening the page would send it to
 * any other host. One from elsewhere shows its description.
 */
function ImageNode({ node }: { node: Extract<PluginUiNode, { type: "image" }> }) {
  const { imageHosts } = useHost().app;
  // The admin surface allows https URLs only (`{ media }`/`{ app }` are the buyer surface's).
  if (typeof node.src !== "string") return null;
  const url = new URL(node.src);
  if (!isPluginHostAllowed(url.hostname, imageHosts, url.port)) return <p className="text-body text-muted-foreground">{node.alt}</p>;
  return (
    <img
      src={url.href}
      alt={node.alt}
      width={node.width}
      height={node.height}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      className="h-auto max-w-full rounded-lg"
    />
  );
}

/** A `page` that is not drawn as a whole dashboard page (a card or dialog body). */
function EmbeddedPage({ node }: { node: Extract<PluginUiNode, { type: "page" }> }) {
  return (
    <div className="space-y-4">
      {node.title || node.description || node.actions?.length ? (
        <div className="flex flex-wrap items-start justify-between gap-2">
          <TitleBlock title={node.title} description={node.description} inCard />
          <ButtonRow buttons={node.actions} size="sm" />
        </div>
      ) : null}
      <Children nodes={node.children} />
    </div>
  );
}

function Node({ node }: { node: PluginUiNode }) {
  switch (node.type) {
    case "page":
      return <EmbeddedPage node={node} />;
    case "section":
      return <SectionNode node={node} />;
    case "card":
      return <CardNode node={node} />;
    case "stack":
      return node.direction === "horizontal" ? (
        <div className={`flex flex-wrap items-center ${ROW_GAP[node.gap ?? "md"]}`}>
          {keyed(node.children).map(([key, child]) => <Node key={key} node={child} />)}
        </div>
      ) : (
        <Children nodes={node.children} className={STACK_GAP[node.gap ?? "md"]} />
      );
    case "columns":
      return (
        <div className={COLUMNS[Math.min(Math.max(node.children.length, 1), 4) as 1 | 2 | 3 | 4]}>
          {keyed(node.children).map(([key, child]) => <div key={key} className="min-w-0"><Node node={child} /></div>)}
        </div>
      );
    case "heading":
      return <Heading text={node.text} level={node.level ?? 2} />;
    case "text":
      return <TextNode node={node} />;
    case "badge":
      return <Badge variant={BADGE_VARIANT[node.tone ?? "neutral"]}>{node.text}</Badge>;
    case "banner":
      return <BannerNode node={node} />;
    case "key-value":
      return <KeyValueNode node={node} />;
    case "stat":
      return <StatNode node={node} />;
    case "table":
      return <TableNode node={node} />;
    case "empty-state":
      return <EmptyStateNode node={node} />;
    case "image":
      return <ImageNode node={node} />;
    case "link":
      // A link block is a line of its own: two in a row never run together.
      return <PluginLink to={node.to} className="block w-fit text-body text-link hover:underline">{node.text}</PluginLink>;
    case "divider":
      return <Separator />;
    case "button":
      return <PluginButton node={node} />;
    case "form":
      return <FormNode node={node} />;
    case "field":
    case "disclosure":
    case "mark":
      // Buyer surface only; an admin document never passes it (nor a toned stack).
      return null;
    case "progress":
      return <ProgressNode node={node} />;
    case "chart":
      return <ChartNode node={node} />;
    case "rich-text":
      return <RichTextNode node={node} />;
    default:
      return <InputNode node={node} />;
  }
}

export interface PluginUiRendererProps {
  document: PluginUiDocument;
  host: PluginUiHost;
  /**
   * `page`: a dashboard page of its own (the root page draws the header);
   * `tab`: one tab of an app page (the dashboard draws the page's title and
   * tabs; the root page's description and actions open the tab);
   * `embedded`: a card, widget or dialog body.
   */
  variant: "page" | "tab" | "embedded";
  /** The page title when the app's root page gives none (its manifest title). */
  fallbackTitle?: string;
  /** Beside the page title (`page` only): "Provided by <app>". */
  badge?: ReactNode;
}

/** Draws one validated document. Callers parse it first (`parsePluginUiDocument`). */
export function PluginUiRenderer({ document, host, variant, fallbackTitle, badge }: PluginUiRendererProps) {
  const t = useMessages(appUiMessages);
  const canUse = canUseApp(usePermissions(), host.app.id);
  const hasActions = useMemo(() => pluginUiRouteActions(document.root).length > 0, [document]);
  const root = document.root;
  const note = hasActions && !canUse ? <p role="note" className="text-body text-muted-foreground">{t("needsUse")}</p> : null;
  return (
    <HostContext.Provider value={host}>
      <InCardContext.Provider value={variant === "embedded"}>
        <div className="@container min-w-0">
          {variant === "page" ? (
            <>
              <PageHeader
                title={(root.type === "page" ? root.title : undefined) || fallbackTitle || host.app.name}
                status={badge}
                actions={root.type === "page" && root.actions?.length ? <ButtonRow buttons={root.actions} /> : undefined}
              />
              <div className="space-y-4">
                {root.type === "page" && root.description ? (
                  <p className="whitespace-pre-wrap break-words text-body text-muted-foreground">{root.description}</p>
                ) : null}
                {note}
                {root.type === "page" ? <Children nodes={root.children} /> : <Node node={root} />}
              </div>
            </>
          ) : variant === "tab" ? (
            <div className="space-y-4">
              {root.type === "page" && (root.description || root.actions?.length) ? (
                <div className="flex flex-wrap items-start justify-between gap-3">
                  {root.description ? <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-body text-muted-foreground">{root.description}</p> : <span />}
                  {root.actions?.length ? <ButtonRow buttons={root.actions} /> : null}
                </div>
              ) : null}
              {note}
              {root.type === "page" ? <Children nodes={root.children} /> : <Node node={root} />}
            </div>
          ) : (
            <div className="space-y-3">
              {note}
              <Node node={root} />
            </div>
          )}
        </div>
      </InCardContext.Provider>
    </HostContext.Provider>
  );
}

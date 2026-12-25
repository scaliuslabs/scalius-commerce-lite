import { classifyFailure, isOnline } from "~/components/admin/states/failure";
import { useOnlineStatus } from "~/components/admin/states/online-status";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { CircleAlert, Loader2, MessageCircleWarning } from "lucide-react";
import { toast } from "~/lib/toast";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { getServerFnError } from "~/lib/api-helpers";
import { Button, whileLoading } from "~/components/ui/button";
import { AdminApiResponseError, readAdminApiError, readSettingsRevisionConflict } from "~/lib/admin-api-error";
import { issueLine, readApiFieldIssues } from "~/lib/api-field-errors";
import { ConfirmDialog } from "./ConfirmDialog";
import { UnsavedChangesGuard, type GuardedLocation } from "./UnsavedChangesGuard";
import { translate, useMessages } from "~/i18n";
import { saveBarMessages } from "~/i18n/save-bar";
import { resourceMessages } from "~/i18n/resource";
import { ariaKeys, matchesShortcut } from "../layout/shortcuts";
import { ADMIN_SESSION_LOST_EVENT } from "~/lib/admin-session-lost";
import { withDashboardBasePath } from "~/lib/dashboard-base-path";
import { focusPageQuietly } from "~/lib/page-focus";
import { MerchantError } from "~/lib/merchant-error";

/**
 * A save that failed after the editor already showed the merchant why.
 * `lines` lists every problem for the save banner (one per field).
 */
export class SaveNotCompleted extends MerchantError {
  /**
   * `focus` maps a line to the control it is about: the banner turns that line
   * into a link that moves focus there.
   */
  constructor(
    message = translate(resourceMessages, "saveFailed"),
    readonly lines: string[] = [message],
    readonly focus: Record<string, () => void> = {},
  ) {
    super(message);
    this.name = "SaveNotCompleted";
  }

  /**
   * Keeps the failure these lines explain, so the bar still names what kind it
   * was: a dropped connection says Retry, someone else's save says Reload,
   * and only a problem in the form says to fix it.
   */
  because(cause: unknown): this {
    this.cause = cause;
    return this;
  }

  /** The kind when the editor knows it without an error underneath, e.g. `refused` for a read-only record. */
  failure?: SaveFailureKind;

  as(kind: SaveFailureKind): this {
    this.failure = kind;
    return this;
  }
}

/**
 * The save lost to a newer saved version (someone else, or another tab, saved
 * first). With a `reload` on the entry the banner offers to load the latest
 * and keep the merchant's edits, as for a settings revision conflict.
 */
export class SaveConflict extends SaveNotCompleted {
  constructor(message = translate(saveBarMessages, "conflict"), lines?: string[]) {
    super(message, lines);
    this.name = "SaveConflict";
    this.failure = "conflict";
  }
}

/**
 * The form's own check refused the save and marked its fields: Save names
 * each of them, as for `problems`, instead of saying that something failed.
 */
export class SaveNeedsFixes extends SaveNotCompleted {}

/**
 * A reason an entry can't be saved yet, in words, and the control that fixes
 * it. An entry can't refuse a save without one: there is no bare "invalid".
 */
export interface SaveProblem {
  message: string;
  /**
   * The DOM id of the control to fix it in: a `SettingsField` or
   * `SettingsCheckbox` with that id shows the message. For a problem several
   * controls share (from and to), the id of the text they all point to.
   */
  target?: string;
  /** Names the field for when its control is not on this screen (another dialog edits the same document). */
  where?: string;
}

/** The problems that hold, from what is wrong at each control (its DOM id); a control with nothing wrong is left out. */
export function problemsAt(controls: Record<string, string | null | undefined | false>): SaveProblem[] {
  return Object.entries(controls).flatMap(([target, message]) => (message ? [{ target, message }] : []));
}

/** One editable card (or dialog form) registered with a save scope. */
export interface SaveBarEntry {
  dirty: boolean;
  /** Protect retained edits even when permission revocation hides the save controls. Defaults to dirty. */
  navigationDirty?: boolean;
  saving?: boolean;
  /**
   * This person may not save it (role, a lock): it asks for no save, and edits
   * made before the permission went still ask before the page is left.
   */
  locked?: boolean;
  /**
   * A new record that is complete as it opens (a courier under its own name):
   * a dialog's Save is ready before the first edit, and closing asks nothing.
   */
  ready?: boolean;
  /**
   * Everything to fix before it can be saved. Pressing Save marks each one's
   * control and lists them all in the banner, each a link to its control.
   */
  problems?: readonly SaveProblem[];
  /** Names the card in the "couldn't save" banner, e.g. "Business details". */
  label?: string;
  /**
   * Where the API's body paths are shown: a map or function from path to the
   * control's DOM id (e.g. `(path) => \`business-${path}\``). A rejected field
   * that is on screen is marked in place (`SettingsField`) instead of listed
   * in the banner. A nested path (`sources.2`) falls back to its first segment.
   */
  fields?: Record<string, string> | ((path: string) => string | undefined);
  /** Rejects when the save failed; the error's message is listed in the banner. */
  save: () => Promise<unknown>;
  discard: () => void;
  /**
   * After a settings revision conflict (someone else saved first): loads the
   * latest saved values and keeps this card's edits. The banner offers it.
   */
  reload?: () => Promise<unknown>;
}

/**
 * Why the last save failed, so the bar and banner offer the one action that
 * helps: fix the fields (`validation`), try again (`connection`: offline, no
 * answer, a fault on our side), reload what someone else saved (`conflict`),
 * or read why it was refused (`refused`: no permission, the record is gone,
 * signed out), which no edit or retry fixes.
 */
export type SaveFailureKind = "validation" | "connection" | "conflict" | "refused";

/** API codes for a write that lost to a newer saved version. */
const NEWER_VERSION_CODE = /revision_conflict$|_changed$|(^|_)stale(_|$)/;

/** What kind of failure one rejected save was; an explained one is judged by what it explains. */
function saveFailureKind(error: unknown): SaveFailureKind {
  if (error instanceof SaveNotCompleted) {
    if (error.failure) return error.failure;
    // Lines the editor wrote about the form itself, with nothing underneath.
    return error.cause === undefined ? "validation" : saveFailureKind(error.cause);
  }
  if (readSettingsRevisionConflict(error)) return "conflict";
  const api = readAdminApiError(error);
  if (api?.status === 409 && api.code && NEWER_VERSION_CODE.test(api.code)) return "conflict";
  if (readApiFieldIssues(error)) return "validation";
  if (isConnectionFailure(error)) return "connection";
  if (api?.status === 401) return "refused";
  const kind = classifyFailure(error);
  if (kind === "forbidden" || kind === "notFound") return "refused";
  return "validation";
}

/** One failure kind for a save of several cards: what the merchant must do first. */
const KIND_PRECEDENCE: readonly SaveFailureKind[] = ["validation", "conflict", "refused", "connection"];

interface SaveProblemLine extends SaveProblem {
  /** The message as the banner lists it. */
  line: string;
}

export interface SaveScopeState {
  dirty: boolean;
  /** Save has something to do: an edit, or a new record that is complete as it opened. */
  savable: boolean;
  navigationDirty: boolean;
  busy: boolean;
  invalid: boolean;
  /** Problems from the last save that no field shows, one line each. */
  errors: string[];
  /** Control id → what's wrong with it, from the last save. */
  fieldErrors: Record<string, string>;
  /** The last save failed (listed problems or marked fields). */
  failed: boolean;
  /** What kind of failure that was; null when the last save didn't fail. */
  failure: SaveFailureKind | null;
  /** Save was pressed while fields were invalid; their messages are showing. */
  revealed: boolean;
  /** What stops a save right now, one line each, prefixed with the card's label. */
  problems: SaveProblemLine[];
  /** The same, from the entries as they are at the moment of the call. */
  readProblems: () => SaveProblemLine[];
  /**
   * Saves every dirty entry; false when any failed (their edits are kept).
   * `all` also saves untouched entries: Save on a new record before any edit,
   * which shows what it still needs.
   */
  saveAll: (options?: { all?: boolean }) => Promise<boolean>;
  discardAll: () => void;
  /**
   * The merchant fixed what these banner lines said: takes them off (the
   * banner closes with its last line). Lines are matched as the save threw them.
   */
  resolveErrors: (lines: string[]) => void;
}

interface SaveRegistry {
  set(id: string, entry: SaveBarEntry): void;
  remove(id: string): void;
}

const SaveBarContext = createContext<SaveRegistry | null>(null);

/**
 * Where a create form's draft (`useCreateDraft`) meets the scope: it hears a
 * successful save and a discard (taking the kept draft off), and its "Restore
 * your unsaved draft?" offer shows in the scope's banner.
 */
export interface SaveScopeDraftSlot {
  /** Called after every save that succeeded, and after Discard; never removed (a create's save outlives its page). */
  listen: (listener: { saved: () => void; discarded: () => void }) => void;
  setOffer: (offer: ReactNode) => void;
}
export const SaveScopeDraftContext = createContext<SaveScopeDraftSlot | null>(null);
const DraftOfferContext = createContext<ReactNode>(null);
/** The scope's live state, for a page's own Save button or submit-on-Enter. */
const SaveStateContext = createContext<SaveScopeState | null>(null);
interface SaveFailure {
  /** Problems that can't be shown next to a field. */
  errors: string[];
  /** Banner line → moves focus to the control it names. */
  focus: Record<string, () => void>;
  fieldErrors: Record<string, string>;
  /** Cards refused because someone else saved first, and their banner lines. */
  conflicts: Array<{ line: string; reload: () => Promise<unknown> }>;
  /** The failure that decides the bar's words (`saveFailureKind`, the first by `KIND_PRECEDENCE`). */
  kind: SaveFailureKind | null;
  attempt: number;
  /** The last Save was for a record nobody had edited yet: its problems count although it is not dirty. */
  untouched: boolean;
  /**
   * Inline validation shows once a field is left (blur). Pressing Save with
   * invalid fields reveals every field's message at once; this counts presses.
   */
  reveal: number;
}
const NO_FAILURE: SaveFailure = { errors: [], focus: {}, fieldErrors: {}, conflicts: [], kind: null, attempt: 0, untouched: false, reveal: 0 };
/** Kept apart from the registry so a failed save re-renders only the banner and marked fields. */
const SaveErrorsContext = createContext<SaveFailure & {
  clearField: (id: string) => void;
  reloadConflicts: () => Promise<void>;
}>({
  ...NO_FAILURE,
  clearField: () => {},
  reloadConflicts: async () => {},
});
/** Control id → what must be fixed there before Save, from every entry's `problems`. */
const SaveProblemsContext = createContext<Record<string, string>>({});

/** What went wrong, in words a merchant can act on. */
function describeSaveError(error: unknown): string {
  if (readSettingsRevisionConflict(error)) return translate(saveBarMessages, "conflict");
  // Offline, nothing is wrong with the form: say the edits wait here.
  if (!isOnline()) return translate(saveBarMessages, "offlineKept");
  return getServerFnError(error);
}

/** Offline, timed out or a server fault: nothing for the merchant to fix, so Retry. */
function isConnectionFailure(error: unknown): boolean {
  if (!isOnline()) return true;
  if (error instanceof AdminApiResponseError) return error.status >= 500;
  const kind = classifyFailure(error);
  return kind === "unreachable" || kind === "unavailable";
}

function failureKind(failure: SaveFailure): SaveFailureKind | null {
  return failure.errors.length > 0 || Object.keys(failure.fieldErrors).length > 0 || failure.conflicts.length > 0 ? failure.kind : null;
}

function problemKey(problems: readonly SaveProblem[] = []): string {
  return problems.map((problem) => `${problem.target ?? ""}\u0000${problem.message}`).join("\u0001");
}

const waitsForSave = (entry: SaveBarEntry) => entry.dirty && !entry.locked;

/** What stops the entries a save takes, one line each. */
function problemLines(entries: Iterable<SaveBarEntry>, all: boolean): SaveProblemLine[] {
  return [...entries]
    .filter((entry) => waitsForSave(entry) || (all && !entry.locked))
    .flatMap((entry) => (entry.problems ?? []).map((problem) => ({
      ...problem,
      line: entry.label ? `${entry.label}: ${problem.message}` : problem.message,
    })));
}

/** The on-screen control (and its label) that shows an API body path. */
function findField(entry: SaveBarEntry, path: string): { id: string; label: string } | null {
  if (!entry.fields || typeof document === "undefined") return null;
  const resolve = (key: string) =>
    typeof entry.fields === "function" ? entry.fields(key) : entry.fields?.[key];
  for (const key of [path, path.split(".")[0]!]) {
    const id = resolve(key);
    if (!id || !document.getElementById(id)) continue;
    const label = document.querySelector(`label[for="${CSS.escape(id)}"]`)?.textContent?.trim();
    return { id, label: label || "" };
  }
  return null;
}

/**
 * Banner lines for one failed entry. A problem shown next to its field is
 * marked there only (one indicator per field); the rest are listed.
 */
function readFailure(entry: SaveBarEntry, error: unknown, fieldErrors: Record<string, string>): string[] {
  const prefix = entry.label ? `${entry.label}: ` : "";
  if (error instanceof SaveNotCompleted) return error.lines.map((line) => prefix + line);
  const issues = readApiFieldIssues(error);
  if (!issues) return [prefix + describeSaveError(error)];
  const lines = issues.flatMap((issue) => {
    const field = findField(entry, issue.path);
    // Listed away from its field: named by its path, so two fields never read as one line.
    if (!field) return [prefix + issueLine(issue)];
    fieldErrors[field.id] ??= issue.message;
    return [];
  });
  return [...new Set(lines)];
}

/**
 * Collects the drafts of everything rendered inside it. `render` draws the
 * controls: the page save bar below, or a dialog's Cancel/Save footer.
 */
export function SaveScope({
  children,
  render,
  savedMessage,
}: {
  children: ReactNode;
  render: (state: SaveScopeState) => ReactNode;
  /** The success toast, e.g. "Category saved" or "Invite sent"; "Changes saved" by default. */
  savedMessage?: string;
}) {
  const t = useMessages(saveBarMessages);
  const entries = useRef(new Map<string, SaveBarEntry>());
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<SaveFailure>(NO_FAILURE);
  const draftListeners = useRef<Array<{ saved: () => void; discarded: () => void }>>([]);
  const [draftOffer, setDraftOffer] = useState<ReactNode>(null);
  const draftSlot = useMemo<SaveScopeDraftSlot>(() => ({
    listen: (listener) => { draftListeners.current.push(listener); },
    setOffer: setDraftOffer,
  }), []);
  const clearField = useCallback((id: string) => {
    setFailure((previous) => {
      if (!(id in previous.fieldErrors)) return previous;
      const { [id]: _cleared, ...rest } = previous.fieldErrors;
      return { ...previous, fieldErrors: rest };
    });
  }, []);
  const resolveErrors = useCallback((lines: string[]) => {
    setFailure((previous) => {
      const errors = previous.errors.filter((line) => !lines.includes(line));
      return errors.length === previous.errors.length ? previous : { ...previous, errors };
    });
  }, []);
  const reloadConflicts = useCallback(async () => {
    const reloaded = failure.conflicts;
    await Promise.all(reloaded.map((conflict) => conflict.reload()));
    // The edits now sit on the latest version: Save again applies them.
    setFailure((previous) => ({
      ...previous,
      errors: previous.errors.filter((line) => !reloaded.some((conflict) => conflict.line === line)),
      conflicts: previous.conflicts.filter((conflict) => !reloaded.includes(conflict)),
    }));
  }, [failure.conflicts]);
  const errorsValue = useMemo(
    () => ({ ...failure, clearField, reloadConflicts }),
    [failure, clearField, reloadConflicts],
  );

  const registry = useMemo<SaveRegistry>(() => ({
    set(id, entry) {
      const previous = entries.current.get(id);
      entries.current.set(id, entry);
      if (
        !previous ||
        previous.dirty !== entry.dirty ||
        (previous.navigationDirty ?? previous.dirty) !== (entry.navigationDirty ?? entry.dirty) ||
        Boolean(previous.saving) !== Boolean(entry.saving) ||
        Boolean(previous.locked) !== Boolean(entry.locked) ||
        Boolean(previous.ready) !== Boolean(entry.ready) ||
        problemKey(previous.problems) !== problemKey(entry.problems)
      ) {
        rerender();
      }
    },
    remove(id) {
      if (entries.current.delete(id)) rerender();
    },
  }), []);

  const list = [...entries.current.values()];
  const problems = problemLines(list, failure.untouched);
  // Fields read theirs apart from the scope, so they draw again only when a problem comes or goes.
  const targeted = list.flatMap((entry) => entry.problems ?? []).filter((problem) => problem.target !== undefined);
  const targetedKey = problemKey(targeted);
  const fieldProblems = useMemo(
    () => Object.fromEntries([...targeted].reverse().map((problem) => [problem.target!, problem.message])),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the problems' content, not the list's identity
    [targetedKey],
  );
  const dirty = list.some(waitsForSave);
  const state: SaveScopeState = {
    dirty,
    savable: dirty || list.some((entry) => entry.ready && !entry.locked),
    navigationDirty: list.some((entry) => entry.navigationDirty ?? entry.dirty),
    busy: saving || list.some((entry) => entry.saving),
    invalid: problems.length > 0,
    errors: failure.errors,
    fieldErrors: failure.fieldErrors,
    failed: failure.errors.length > 0 || Object.keys(failure.fieldErrors).length > 0,
    failure: failureKind(failure),
    revealed: failure.reveal > 0,
    problems,
    readProblems: () => problemLines(entries.current.values(), failure.untouched),
    async saveAll(options) {
      const all = options?.all === true;
      // Shopify: Save stays pressable; it shows what to fix instead of saving. This attempt is
      // about the fields now: what an earlier attempt failed with (a 500, a conflict) no longer speaks.
      const showFixes = () => setFailure((previous) => ({ ...NO_FAILURE, attempt: previous.attempt, untouched: all, reveal: previous.reveal + 1 }));
      if (problemLines(list, all).length > 0) {
        showFixes();
        return false;
      }
      setSaving(true);
      const errors: string[] = [];
      const focus: Record<string, () => void> = {};
      const fieldErrors: Record<string, string> = {};
      const conflicts: SaveFailure["conflicts"] = [];
      let kind: SaveFailure["kind"] = null;
      let failed = false;
      let needsFixes = false;
      try {
        // Cards are separate documents: save each, keep the edits of any that fail.
        for (const entry of [...entries.current.values()]) {
          if (entry.locked || (!entry.dirty && !all)) continue;
          try {
            await entry.save();
          } catch (error) {
            failed = true;
            if (error instanceof SaveNeedsFixes) {
              needsFixes = true;
              continue;
            }
            const lines = readFailure(entry, error, fieldErrors);
            errors.push(...lines);
            if (error instanceof SaveNotCompleted) {
              const prefix = entry.label ? `${entry.label}: ` : "";
              for (const [line, move] of Object.entries(error.focus)) focus[prefix + line] = move;
            }
            const entryKind = saveFailureKind(error);
            // The card can load the newer version and keep its edits: the banner offers that.
            if (entry.reload && entryKind === "conflict") conflicts.push({ line: lines[0]!, reload: entry.reload });
            // Something to fix outranks "try again": a retry can't fix it.
            if (kind === null || KIND_PRECEDENCE.indexOf(entryKind) < KIND_PRECEDENCE.indexOf(kind)) kind = entryKind;
          }
        }
      } finally {
        setSaving(false);
      }
      if (needsFixes && errors.length === 0 && Object.keys(fieldErrors).length === 0) {
        showFixes();
        return false;
      }
      setFailure((previous) => ({
        untouched: all,
        errors,
        focus,
        fieldErrors,
        conflicts,
        kind,
        attempt: previous.attempt + 1,
        reveal: !failed ? 0 : needsFixes ? previous.reveal + 1 : previous.reveal,
      }));
      if (!failed) {
        toast.success(savedMessage ?? t("saved"));
        for (const listener of draftListeners.current) listener.saved();
      }
      return !failed;
    },
    discardAll() {
      for (const entry of entries.current.values()) {
        if (waitsForSave(entry)) entry.discard();
      }
      setFailure((previous) => ({ ...NO_FAILURE, attempt: previous.attempt }));
      for (const listener of draftListeners.current) listener.discarded();
    },
    resolveErrors,
  };

  return (
    <SaveBarContext.Provider value={registry}>
      <SaveErrorsContext.Provider value={errorsValue}>
        <SaveProblemsContext.Provider value={fieldProblems}>
          <SaveStateContext.Provider value={state}>
            <SaveScopeDraftContext.Provider value={draftSlot}>
              <DraftOfferContext.Provider value={draftOffer}>
                {children}
                {render(state)}
              </DraftOfferContext.Provider>
            </SaveScopeDraftContext.Provider>
          </SaveStateContext.Provider>
        </SaveProblemsContext.Provider>
      </SaveErrorsContext.Provider>
    </SaveBarContext.Provider>
  );
}

/**
 * What is wrong with one control: `problem` is what its card says must be
 * fixed before Save (shown once the field is left, or Save `revealed` it),
 * `error` the last save's verdict, cleared with `clear` when the merchant
 * edits it. `SettingsField` does this for its `id`.
 */
export function useFieldProblem(id: string): { problem: string | undefined; error: string | undefined; clear: () => void; revealed: boolean } {
  const { fieldErrors, clearField, reveal } = useContext(SaveErrorsContext);
  const problem = useContext(SaveProblemsContext)[id];
  return { problem, error: fieldErrors[id], clear: () => clearField(id), revealed: reveal > 0 };
}

/** A problem Save revealed: a marked field, or what a card said is wrong. */
interface RevealedProblem {
  line: string;
  element?: HTMLElement;
  /** From a card's `problems` (else a marked field). */
  problem?: SaveProblemLine;
}

/** Brings a control into view below the top bar and puts the cursor there. */
/**
 * Marks a section that saves with its own button (a password change, a
 * two-step setup) on a save bar page: Save on the bar never lists, counts or
 * focuses its fields. Put it on the section's root: `{...{ [OWN_SAVE_ATTRIBUTE]: "" }}`.
 */
export const OWN_SAVE_ATTRIBUTE = "data-own-save";

/** The invalid controls the save bar's Save is about: none inside a section with its own save. */
function invalidControls(container: ParentNode): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('[aria-invalid="true"]:not([disabled])')]
    .filter((element) => !element.closest(`[${OWN_SAVE_ATTRIBUTE}]`));
}

const FOCUSABLE = "input,select,textarea,button,a[href],[tabindex]";

function moveTo(element: HTMLElement | null) {
  if (!element) return;
  // A group of choices is named by its box: the cursor goes to the first one in it.
  const control = element.matches(FOCUSABLE) ? element : element.querySelector<HTMLElement>(`:is(${FOCUSABLE}):not([disabled])`) ?? element;
  control.scrollIntoView?.({ block: "center" });
  control.focus({ preventScroll: true });
}

const messageOf = (element: HTMLElement) =>
  element.closest('[data-slot="field"]')?.querySelector('[data-slot="field-error"]')?.textContent?.trim();

/** "Default method: Choose a method checkout offers.": the field's label and its message. */
function describeControl(element: HTMLElement, t: (key: "unnamedField") => string): string {
  const field = element.closest('[data-slot="field"]');
  const label = (element.id ? document.querySelector(`label[for="${CSS.escape(element.id)}"]`)?.textContent : null)
    ?? element.getAttribute("aria-label")
    ?? field?.querySelector('[data-slot="field-label"]')?.textContent
    ?? null;
  const message = messageOf(element);
  const name = label?.trim() || t("unnamedField");
  return message ? `${name}: ${message}` : name;
}

/** A banner line; one that names a control is a link that moves focus to it (Shopify's "fix 2 problems"). */
function ProblemLine({ line, focus }: { line: string; focus: Record<string, () => void> }) {
  const move = focus[line];
  if (!move) return <>{line}</>;
  return (
    <button type="button" className="text-start underline underline-offset-2 hover:no-underline" onClick={move}>
      {line}
    </button>
  );
}

/**
 * Shopify's server-error banner: put it under the page (or dialog) title.
 * After a failed save it lists the problems and moves focus to the first
 * invalid field, or to itself when no field is marked.
 */
export function SaveErrorBanner() {
  const t = useMessages(saveBarMessages);
  const failure = useContext(SaveErrorsContext);
  const { errors, focus, fieldErrors, conflicts, attempt, reveal, reloadConflicts } = failure;
  const scope = useContext(SaveStateContext);
  const kind = failureKind(failure);
  const ref = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLSpanElement>(null);
  const [inDialog, setInDialog] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  useEffect(() => setReloadError(null), [attempt]);
  useLayoutEffect(() => {
    setInDialog(Boolean(anchor.current?.closest("[role=dialog]")));
  }, []);
  // Marked fields carry their own message. A page adds one count of them
  // (Polaris: "To save, fix 2 problems"); a dialog's fields are all in view.
  const marked = inDialog ? 0 : Object.keys(fieldErrors).length;
  // Save pressed while something is invalid: name every problem (each marked
  // field, then what the cards said), never a bare "fix the highlighted
  // fields", and move to the first one.
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const serverMarked = useRef(fieldErrors);
  serverMarked.current = fieldErrors;
  const [revealed, setRevealed] = useState<RevealedProblem[]>([]);
  useEffect(() => {
    if (reveal === 0) {
      setRevealed([]);
      return;
    }
    const current = scopeRef.current;
    const container = anchor.current?.closest("[role=dialog]") ?? document;
    // A field the last save marked is already counted.
    const fields = invalidControls(container)
      .filter((element) => !(element.id && element.id in serverMarked.current));
    const problems = current?.readProblems() ?? [];
    const listed = new Set<SaveProblemLine>();
    const lines = fields.flatMap((element): RevealedProblem[] => {
      const notes = element.getAttribute("aria-describedby")?.split(" ") ?? [];
      const own = problems.find((problem) => problem.target !== undefined && problem.target === element.id);
      const shared = own ? undefined : problems.find((problem) => problem.target !== undefined && notes.includes(problem.target));
      if (shared) {
        if (listed.has(shared)) return [];
        listed.add(shared);
        return [{ line: shared.line, problem: shared, element }];
      }
      if (own) listed.add(own);
      const message = messageOf(element);
      // A form's error names no control: the field that shows its words is it.
      const said = message && problems.find((problem) => problem.target === undefined && problem.message === message);
      if (said) listed.add(said);
      const line = describeControl(element, t);
      return [{ line: own && !message ? `${line}: ${own.message}` : line, element }];
    });
    for (const problem of problems) {
      if (listed.has(problem)) continue;
      const target = problem.target ? document.getElementById(problem.target) : null;
      lines.push({ line: target || !problem.where ? problem.line : `${problem.where}: ${problem.message}`, problem, ...(target ? { element: target } : {}) });
    }
    const unique = lines.filter((line, index) => lines.findIndex((other) => other.line === line.line) === index);
    setRevealed(unique);
    const first = unique.find((line) => line.element)?.element;
    if (first) moveTo(first);
    else if (unique.length > 0) requestAnimationFrame(() => moveTo(ref.current));
  }, [reveal, t]);
  // A line goes once it's fixed: its field is no longer marked, its problem gone.
  const shownRevealed = revealed.filter((line) => line.problem
    ? scope?.problems.some((problem) => problem.line === line.problem!.line)
    : line.element
      ? line.element.isConnected && line.element.getAttribute("aria-invalid") === "true"
      : true);
  const revealFocus = Object.fromEntries(shownRevealed.flatMap((line) => {
    const element = line.element;
    return element ? [[line.line, () => moveTo(element)] as const] : [];
  }));
  // Once per failed save (not when a dialog reopens): the first marked field,
  // else the banner, takes focus.
  const seenAttempt = useRef(attempt);
  useEffect(() => {
    if (attempt === seenAttempt.current) return;
    seenAttempt.current = attempt;
    // The save got past what an earlier Save revealed: a field marked again now has another message.
    setRevealed([]);
    if (errors.length === 0 && Object.keys(fieldErrors).length === 0) return;
    const container = anchor.current?.closest("[role=dialog]") ?? document;
    const field = invalidControls(container)[0] ?? null;
    const banner = ref.current;
    if (field) {
      field.focus();
    } else if (banner) {
      banner.focus();
      banner.scrollIntoView({ block: "nearest" });
    }
  }, [attempt, errors, fieldErrors]);
  // Each line once: it is also the list's key.
  const lines = [...new Set([...errors, ...shownRevealed.map((line) => line.line)])];
  const lineFocus = { ...revealFocus, ...focus };
  const count = lines.length + marked;
  const validation = kind === "validation" || (kind === null && shownRevealed.length > 0);
  const draftOffer = useContext(DraftOfferContext);
  return (
    <>
      <span ref={anchor} hidden />
      {/* A create form's kept draft, offered back where the page's save messages appear. */}
      {draftOffer}
      {count === 0 ? null : (
        <Alert ref={ref} tabIndex={-1} variant="destructive" className="scroll-mt-4">
          <CircleAlert aria-hidden="true" />
          <AlertTitle>
            {!validation || (count === 1 && errors.length)
              ? t("notSavedOne")
              : count === 1 ? t("fixOne") : t("notSavedMany", { count })}
          </AlertTitle>
          {lines.length === 0 ? null : (
            <AlertDescription>
              {lines.length === 1 ? (
                <p><ProblemLine line={lines[0]!} focus={lineFocus} /></p>
              ) : (
                <ul className="list-disc space-y-1 ps-4">
                  {lines.map((line) => <li key={line}><ProblemLine line={line} focus={lineFocus} /></li>)}
                </ul>
              )}
              {conflicts.length === 0 ? null : (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-2"
                  loading={reloading}
                  onClick={() => void (async () => {
                    setReloading(true);
                    setReloadError(null);
                    try {
                      await reloadConflicts();
                    } catch (error) {
                      // Cancelled merge choices keep the existing conflict; failed reads stay retryable.
                      if (!(error instanceof SaveConflict)) {
                        const kind = classifyFailure(error);
                        setReloadError(t(kind === "offline" || kind === "unreachable" ? "offline" : "serverError"));
                      }
                    } finally {
                      setReloading(false);
                    }
                  })()}
                >
                  {t("reloadKeepEdits")}
                </Button>
              )}
              {reloadError ? <p className="mt-2">{reloadError}</p> : null}
              {/* A dialog's own Save sits right below; a page gets Retry here. */}
              {kind === "connection" && scope && !inDialog ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-2"
                  loading={scope.busy}
                  onClick={() => void scope.saveAll()}
                >
                  {t("retry")}
                </Button>
              ) : null}
            </AlertDescription>
          )}
        </Alert>
      )}
    </>
  );
}

/**
 * Shopify's contextual save bar for a whole page: the whole top bar turns into
 * a light bar, the message first, then Discard and Save. Discard and
 * leaving the page with unsaved changes both ask first. A new record names
 * itself in the bar ("Unsaved product") and in the success toast.
 */
export function SaveBarProvider({
  children,
  unsavedLabel,
  savedMessage,
  keepsDraft,
}: {
  children: ReactNode;
  unsavedLabel?: string;
  savedMessage?: string;
  /** A navigation that keeps the page's drafts on screen, so leaving doesn't ask (`UnsavedChangesGuard`). */
  keepsDraft?: (current: GuardedLocation, next: GuardedLocation) => boolean;
}) {
  return (
    <SaveScope savedMessage={savedMessage} render={(state) => <SaveBar state={state} unsavedLabel={unsavedLabel} keepsDraft={keepsDraft} />}>
      {children}
    </SaveScope>
  );
}

/**
 * The bar's buttons: 44px on phones (C6), 32px from md inside the 44px bar
 * (6px around them, so their 8px corners sit concentric in its 12px corners).
 * Discard is the neutral secondary, Save the near-black primary, in both themes.
 */
const DISCARD_BUTTON =
  "relative inline-flex h-11 shrink-0 items-center rounded-lg bg-save-bar-secondary px-3 text-body font-medium text-save-bar-foreground hover:bg-save-bar-secondary-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-save-bar-ring focus-visible:ring-offset-1 focus-visible:ring-offset-save-bar disabled:pointer-events-none disabled:opacity-50 md:pointer-fine:h-8";
const SAVE_BUTTON =
  "relative inline-flex h-11 shrink-0 items-center rounded-lg bg-save-bar-primary px-3 text-body font-medium text-save-bar-primary-foreground hover:bg-save-bar-primary-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-save-bar-ring focus-visible:ring-offset-1 focus-visible:ring-offset-save-bar aria-disabled:pointer-events-none aria-disabled:opacity-50 md:pointer-fine:h-8";

function SaveBar({ state, unsavedLabel, keepsDraft }: {
  state: SaveScopeState;
  unsavedLabel?: string;
  keepsDraft?: (current: GuardedLocation, next: GuardedLocation) => boolean;
}) {
  const t = useMessages(saveBarMessages);
  const { dirty, busy, invalid, failure, revealed } = state;
  const online = useOnlineStatus();
  // The bar says what happened and the one action that helps (Polaris: the bar mirrors the banner).
  const message =
    failure === "conflict" ? t("conflictBar")
      : failure === "connection" ? t(online ? "retryBar" : "offlineBar")
        : failure === "refused" ? t("refusedBar")
          : failure === "validation" ? (Object.keys(state.fieldErrors).length ? t("fixErrors") : t("notSavedBar"))
            : invalid && revealed ? t("fixProblems") : unsavedLabel ?? t("unsavedChanges");
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  // A new record shows its bar before the first edit (P5), as Shopify's "Unsaved product" does.
  const shown = dirty || unsavedLabel !== undefined;
  const save = () => state.saveAll({ all: !dirty });
  const saveRef = useRef(save);
  saveRef.current = save;
  // ⌘S / Ctrl+S saves the page from any field while the bar shows. Esc never discards.
  useEffect(() => {
    if (!shown) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!matchesShortcut("save", event)) return;
      event.preventDefault();
      if (!busy) void saveRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [shown, busy]);
  // Signed out mid-edit: keep the page and its edits; sign in again in a new tab, then Save.
  useEffect(() => {
    if (!dirty) return;
    const onSessionLost = () =>
      toast.error(t("sessionLost"), {
        id: ADMIN_SESSION_LOST_EVENT,
        duration: Infinity,
        action: { label: t("signInNewTab"), onClick: () => window.open(withDashboardBasePath("/auth/login"), "_blank", "noopener") },
      });
    window.addEventListener(ADMIN_SESSION_LOST_EVENT, onSessionLost);
    return () => window.removeEventListener(ADMIN_SESSION_LOST_EVENT, onSessionLost);
  }, [dirty, t]);
  // The bar takes over the whole top bar (the page itself when there is none, as in tests).
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useEffect(() => setSlot(document.getElementById("admin-top-bar") ?? document.body), []);
  // Saved or discarded: focus goes back to the page, never to nowhere. Only after the
  // bar was up (its buttons held focus): on a page's first render nothing has moved
  // focus, and focusing the page then drew the ring around it on every direct load.
  const wasDirty = useRef(false);
  useEffect(() => {
    if (dirty) {
      wasDirty.current = true;
      return;
    }
    if (!wasDirty.current) return;
    wasDirty.current = false;
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === document.body) focusPageQuietly();
    });
    return () => cancelAnimationFrame(frame);
  }, [dirty]);
  return (
    <>
      <UnsavedChangesGuard isDirty={state.navigationDirty} isSubmitting={busy} keepsDraft={keepsDraft} />
      <ConfirmDialog
        open={confirmDiscard && dirty}
        onOpenChange={setConfirmDiscard}
        title={t("discardTitle")}
        description={t("discardDescription")}
        cancelLabel={t("continueEditing")}
        confirmLabel={t("discardChanges")}
        onConfirm={() => {
          state.discardAll();
          setConfirmDiscard(false);
        }}
      />
      {/* Always mounted, so screen readers hear the bar appear and its message change. */}
      <p role="status" className="sr-only">{shown ? message : ""}</p>
      {shown && slot
        ? createPortal(
            // The contextual save bar: the whole top bar turns light (a light bar
            // on the black frame in both themes), the message first, then Discard
            // and Save. It snaps in with a flash (global.css `[data-save-bar]`).
            <div
              role="region"
              data-save-bar=""
              aria-label={unsavedLabel ?? t("unsavedChanges")}
              className="absolute inset-0 z-30 flex items-center justify-between gap-2 bg-save-bar ps-3 pe-2 text-save-bar-foreground md:inset-x-2 md:inset-y-1.5 md:rounded-xl md:p-1.5 md:ps-4 nav:inset-s-0"
            >
              <p className="flex min-w-0 items-center gap-2 text-body font-medium" title={message}>
                <MessageCircleWarning className="size-4 shrink-0" aria-hidden="true" />
                <span className="line-clamp-2 md:truncate">{message}</span>
              </p>
              <div className="flex shrink-0 gap-2">
                <button
                  type="button"
                  className={DISCARD_BUTTON}
                  disabled={busy || !dirty}
                  onClick={() => setConfirmDiscard(true)}
                >
                  {t("discard")}
                </button>
                <button
                  type="button"
                  className={SAVE_BUTTON}
                  aria-keyshortcuts={ariaKeys("save")}
                  {...whileLoading(busy, { onClick: () => void save() })}
                >
                  <span className={busy ? "invisible" : undefined}>{t("save")}</span>
                  {busy ? (
                    <span className="absolute inset-0 flex items-center justify-center">
                      <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                    </span>
                  ) : null}
                </button>
              </div>
            </div>,
            slot,
          )
        : null}
    </>
  );
}

/** The nearest save scope's state (null outside one), e.g. for an editor's own Save button. */
export function useSaveScope(): SaveScopeState | null {
  return useContext(SaveStateContext);
}

/**
 * Registers a card's draft with the nearest save scope. Returns whether one
 * is present, so an editor used outside one can keep its own buttons.
 */
export function useSaveBar(entry: SaveBarEntry): boolean {
  const registry = useContext(SaveBarContext);
  const id = useId();
  useLayoutEffect(() => {
    registry?.set(id, entry);
  });
  useEffect(() => () => registry?.remove(id), [registry, id]);
  return registry !== null;
}

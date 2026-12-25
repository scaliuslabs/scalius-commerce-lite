// What the save bar says after a refused Save, and where it moves focus. Loaded
// with the first edit (`SaveErrorBanner`): no page needs it to be drawn.
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { CircleAlert } from "lucide-react";
import { classifyFailure } from "~/components/admin/states/failure";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { useMessages } from "~/i18n";
import { saveBarMessages } from "~/i18n/save-bar";
import { OWN_SAVE_ATTRIBUTE, SaveConflict, type SaveFailureKind, type SaveFailureState, type SaveProblemLine, type SaveScopeState } from "./SaveBar";

/** A problem Save revealed: a marked field, or what a card said is wrong. */
interface RevealedProblem {
  line: string;
  element?: HTMLElement;
  /** From a card's `problems` (else a marked field). */
  problem?: SaveProblemLine;
}

/** The invalid controls the save bar's Save is about: none inside a section with its own save. */
function invalidControls(container: ParentNode): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('[aria-invalid="true"]:not([disabled])')]
    .filter((element) => !element.closest(`[${OWN_SAVE_ATTRIBUTE}]`));
}

const FOCUSABLE = "input,select,textarea,button,a[href],[tabindex]";

/** Brings a control into view below the top bar and puts the cursor there. */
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

export function SaveProblemList({ failure, kind, scope, anchor, seen }: {
  failure: SaveFailureState;
  kind: SaveFailureKind | null;
  scope: SaveScopeState | null;
  /** Where the banner stands: tells a dialog's fields from the page's. */
  anchor: RefObject<HTMLElement | null>;
  /** The save already answered for when the banner appeared. */
  seen: number;
}) {
  const t = useMessages(saveBarMessages);
  const { errors, focus, fieldErrors, conflicts, attempt, reveal, reloadConflicts } = failure;
  const ref = useRef<HTMLDivElement>(null);
  const [inDialog, setInDialog] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  useEffect(() => setReloadError(null), [attempt]);
  useLayoutEffect(() => {
    setInDialog(Boolean(anchor.current?.closest("[role=dialog]")));
  }, [anchor]);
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
  }, [anchor, reveal, t]);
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
  const seenAttempt = useRef(seen);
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
  }, [anchor, attempt, errors, fieldErrors]);
  // Each line once: it is also the list's key.
  const lines = [...new Set([...errors, ...shownRevealed.map((line) => line.line)])];
  const lineFocus = { ...revealFocus, ...focus };
  const count = lines.length + marked;
  const validation = kind === "validation" || (kind === null && shownRevealed.length > 0);
  if (count === 0) return null;
  return (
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
  );
}

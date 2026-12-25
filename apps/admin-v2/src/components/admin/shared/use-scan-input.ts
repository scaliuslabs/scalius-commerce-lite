import { useCallback, useEffect, useRef, useState } from "react";

/** A scanner types faster than this between two keys; a person does not. */
const KEY_GAP_MS = 100;
/** In a number field a quick typist also ends with Enter: only a run this long is a scan there. */
const NUMBER_FIELD_CODE = 6;

function numberField(target: EventTarget | null): HTMLInputElement | null {
  return target instanceof HTMLInputElement && (target.type === "number" || ["numeric", "decimal"].includes(target.inputMode)) ? target : null;
}

/** A field that takes text takes a scanned code itself: a search box, a "type a code" field. */
function takesText(target: EventTarget | null): boolean {
  if (numberField(target)) return false;
  if (target instanceof HTMLInputElement) return !["checkbox", "radio", "button", "submit"].includes(target.type);
  return target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || (target instanceof HTMLElement && target.isContentEditable);
}

/**
 * The scans of a page. A keyboard scanner (USB or Bluetooth) types the code
 * and Enter wherever the focus is, so the page listens before its buttons and
 * number fields do: the Enter presses nothing and the digits stay in no count.
 * The camera and a typed code go through `scan`.
 *
 * Scans are handled one at a time, in order, each after the answer of the one
 * before, by the `onScan` of the moment it was read (its mode, its location).
 * `waiting` is how many have no answer yet; leaving the page then asks first.
 */
export function useScanInput(onScan: (code: string) => unknown, enabled = true): { scan: (code: string) => void; waiting: number } {
  const handler = useRef(onScan);
  handler.current = onScan;
  const queue = useRef<Array<() => unknown>>([]);
  const running = useRef(false);
  const [waiting, setWaiting] = useState(0);

  const scan = useCallback((code: string) => {
    const handle = handler.current;
    queue.current.push(() => handle(code));
    if (running.current) {
      setWaiting(queue.current.length + 1);
      return;
    }
    running.current = true;
    void (async () => {
      for (let next = queue.current.shift(); next; next = queue.current.shift()) {
        try {
          const answer = next();
          if (answer instanceof Promise) {
            setWaiting(queue.current.length + 1);
            await answer;
          }
        } catch (error) {
          console.error("[scan] a scan failed", error);
        }
      }
      running.current = false;
      setWaiting(0);
    })();
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let typed = "";
    let lastKeyAt = 0;
    let spaceTaken = false;
    let field: { input: HTMLInputElement; value: string } | null = null;
    const swallow = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
      if (event.key !== "Enter" && event.key.length !== 1) return;
      if (takesText(event.target)) {
        typed = "";
        return;
      }
      // The key's own time: a page busy drawing the last scan never splits a code.
      if (event.timeStamp - lastKeyAt > KEY_GAP_MS) {
        typed = "";
        const input = numberField(event.target);
        field = input ? { input, value: input.value } : null;
      }
      lastKeyAt = event.timeStamp;
      if (event.key !== "Enter") {
        typed += event.key;
        // A space inside a code would press the focused button too (some browsers press it as the key comes up).
        if (event.key === " ") {
          spaceTaken = typed.length > 1 && !field;
          if (spaceTaken) swallow(event);
        }
        return;
      }
      const code = typed.trim();
      typed = "";
      if (code.length < (field ? NUMBER_FIELD_CODE : 2)) return;
      swallow(event);
      if (field) {
        // React reads the field through its own setter.
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field.input, field.value);
        field.input.dispatchEvent(new Event("input", { bubbles: true }));
        field = null;
      }
      scan(code);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key !== " " || !spaceTaken) return;
      spaceTaken = false;
      swallow(event);
    };
    window.addEventListener("keydown", onKeyDown, { capture: true });
    window.addEventListener("keyup", onKeyUp, { capture: true });
    return () => {
      window.removeEventListener("keydown", onKeyDown, { capture: true });
      window.removeEventListener("keyup", onKeyUp, { capture: true });
    };
  }, [enabled, scan]);

  useEffect(() => {
    if (waiting === 0) return;
    const ask = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [waiting]);

  return { scan, waiting };
}

/**
 * A buyer's own event, as a browser runs it. Between two listeners of a real click or choice the browser runs what waits
 * (promises, `queueMicrotask`); `dispatchEvent` from a script, all a test can do by itself, runs that after the last one,
 * and hides every fault that lives in between (a cart check sent before the delivery options let go of the old country's).
 */
interface Listener { type: string; run: EventListenerOrEventListenerObject; capture: boolean; once: boolean; signal?: AbortSignal | null; removed: boolean }
/** Kept on the element itself: happy-dom hands out a select as a proxy, which is another key but the same properties. */
const NOTED = Symbol("listeners");
type Noted = EventTarget & { [NOTED]?: Listener[] };
const listenersOf = (target: EventTarget) => (target as Noted)[NOTED] ?? [];

/** Whose own methods they are: happy-dom's nodes share a prototype that is not the global `EventTarget`, and its window has its own. */
function owner(of: object): EventTarget {
  let at = of;
  while (!Object.hasOwn(at, "addEventListener")) at = Object.getPrototypeOf(at) as object;
  return at as EventTarget;
}

/** Notes every listener added from now on; the returned function puts the browser's own methods back. */
export function noteListeners(): () => void {
  const captures = (options: unknown) => typeof options === "object" && options !== null ? Boolean((options as AddEventListenerOptions).capture) : Boolean(options);
  const undo = [...new Set([owner(document), owner(window)])].map((methods) => {
    const { addEventListener, removeEventListener } = methods;
    methods.addEventListener = function (this: EventTarget, type: string, run: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
      // Called bare (`addEventListener(…)`), it is the window's.
      const target = (this ?? window) as Noted;
      if (run) {
        const more = typeof options === "object" ? options : {};
        target[NOTED] = [...listenersOf(target), { type, run, capture: captures(options), once: more.once === true, signal: more.signal, removed: false }];
      }
      return addEventListener.call(target, type, run, options);
    };
    methods.removeEventListener = function (this: EventTarget, type: string, run: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) {
      const target = this ?? window;
      for (const each of listenersOf(target)) if (each.type === type && each.run === run && each.capture === captures(options)) each.removed = true;
      return removeEventListener.call(target, type, run, options);
    };
    return () => Object.assign(methods, { addEventListener, removeEventListener });
  });
  return () => { for (const back of undo) back(); };
}

/** Runs the noted listeners of `type` from the window down to the element and back up, with what waits after each one. */
export async function userEvent(target: Element, type: string): Promise<void> {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "target", { value: target });
  const path: EventTarget[] = [];
  for (let at: Node | null = target; at; at = at.parentNode) path.push(at);
  path.push(window);
  const phase = (nodes: EventTarget[], capture: boolean) => nodes.flatMap((node) => listenersOf(node).filter((each) => each.type === type && each.capture === capture).map((each) => ({ node, each })));
  for (const { node, each } of [...phase([...path].reverse(), true), ...phase(path, false)]) {
    if (each.removed || each.signal?.aborted) continue;
    if (each.once) each.removed = true;
    if (typeof each.run === "function") each.run.call(node, event);
    else each.run.handleEvent(event);
    for (let waiting = 0; waiting < 20; waiting += 1) await Promise.resolve();
  }
}

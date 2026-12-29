/**
 * The real storefront in the editor's canvas, and the bridge to it.
 *
 * Every page the editor shows is a frame of its own, all in one place on the
 * canvas. A new page is drawn under the shown one and comes up, in one
 * frame, when its first screen is complete (its bridge says `drawn`): the
 * canvas is never empty and never half a page. The pages last shown stay
 * alive and come back at once where they were left; `prepare` draws a page
 * the merchant is likely to open next. While the editor opens, the
 * storefront's embed page shows the last picture of the page
 * (preview-session.ts has the session all frames share).
 *
 * The bridge in the page reports where its marked parts are; the editor
 * draws outlines in its own overlay. Every message is read only from a
 * frame's window at the storefront's exact origin (Platform settings) and
 * sent only to that origin.
 *
 * Commands are never lost: each carries a sequence number, and the latest
 * command of each kind (per section or region) stays in an outbox until the
 * page acknowledges it, and is sent again when its ack is late. A page that
 * comes up is brought to the working document by its difference from what it
 * shows (use-preview-sync.ts), so nothing waits in the outbox for it.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  THEME_EDITOR_SOURCE,
  THEME_PREVIEW_EMBED_PATH,
  isTrustedThemeEditorEvent,
  readThemePreviewMessage,
  type ThemeEditorMessage,
  type ThemePreviewRect,
  type ThemePreviewField,
  type ThemePreviewShows,
  type ThemeTextField,
} from "@scalius/shared/theme-editor-bridge";
import { PREVIEW_SESSION_MARGIN_MS, PreviewSessionError, previewSession, storefrontOrigin } from "./preview-session";

/** How long a page has to say hello before it counts as lost. */
const PREVIEW_HELLO_TIMEOUT_MS = 15_000;
/** How long after its load event: a page without the bridge (the session ended, a refused frame) never says it. */
const PREVIEW_HELLO_AFTER_LOAD_MS = 500;
/** A command not acknowledged by then is sent again (a render or paint has longer: it waits on the server). */
export const PREVIEW_ACK_TIMEOUT_MS = 600;
export const PREVIEW_RENDER_ACK_TIMEOUT_MS = 3_000;
/** After this many unanswered sends the page loads again (from the saved draft, then the unsaved edits). */
export const PREVIEW_MAX_SENDS = 5;
/** Pages kept alive, the shown one with them: as many as the machine carries. */
export const previewPagesMax = () => {
  const { deviceMemory = 8 } = navigator as Navigator & { deviceMemory?: number };
  return deviceMemory >= 8 ? 6 : deviceMemory >= 4 ? 4 : 2;
};

type Outgoing<Message> = Message extends { source: string } ? Omit<Message, "source" | "seq"> : never;
export type PreviewCommand = Exclude<Outgoing<ThemeEditorMessage>, { type: "connect" | "code" | "look" }>;
/** Commands about the canvas, not the document: a published version takes them too. */
const VIEW_COMMANDS: ReadonlySet<string> = new Set(["inspector", "reveal", "field"]);

/** The outbox key of a command: its latest one replaces an older one with the same key (canonical renders follow text and frame patches, so patches are not kept). */
export function previewCommandKey(command: PreviewCommand): string | null {
  switch (command.type) {
    case "text":
    case "frame": return null;
    case "arrange": return `arrange:${command.region}`;
    case "render": {
      const only = (command.body as { only?: unknown } | null)?.only;
      return typeof only === "string" ? `render:${only}` : "render:regions";
    }
    default: return command.type;
  }
}

interface Pending {
  seq: number;
  command: PreviewCommand;
  sentAt: number;
  sends: number;
  /** A newer drawing asked for while this one is on its way: it goes next, and only the newest does. */
  next?: PreviewCommand;
}
/** Commands the storefront's server answers: one of a kind at a time. */
const DRAWN_BY_SERVER: ReadonlySet<string> = new Set(["render", "paint"]);

export type PreviewPhase = "connecting" | "ready" | "failed" | "blocked" | "no-url";

export interface PreviewLayout {
  rects: Readonly<Record<string, ThemePreviewRect>>;
  scrollY: number;
  height: number;
  field?: ThemePreviewField | null;
}

export type PreviewFieldTarget = Pick<ThemePreviewField, "id" | "field">;

interface PreviewVisualSnapshot {
  layout: PreviewLayout;
  hovered: string | null;
}

/** Frame geometry changes independently of the editor's working document. */
export interface PreviewVisualSource {
  getSnapshot: () => PreviewVisualSnapshot;
  subscribe: (listener: () => void) => () => void;
}

/** A frame as the canvas draws it; the picture of a page has no path. */
export interface PreviewFrame { id: number; src: string; path: string | null }

/** What the shown page is, once it answers: the document it was drawn from, and whether this editor has brought it further since. */
export interface ShownPage {
  id: number;
  /** The page asked for, and the address it is at now (a link the merchant followed moves it). */
  path: string;
  at: string;
  shows: ThemePreviewShows;
  /** Its document is new here: just drawn, or the merchant went to it inside the frame. */
  fresh: boolean;
}

/** What a frame said so far: the shown one's is on the editor, the others' wait for their turn. */
interface Page {
  path: string;
  at: string | null;
  shows: ThemePreviewShows | null;
  connected: boolean;
  drawn: boolean;
  /** It has been on show: this editor's edits since are in it. */
  seen: boolean;
  /** An edit did not reach it. */
  spoiled: boolean;
  shownAt: number;
  marks: readonly string[];
  fields: boolean;
  layout: PreviewLayout;
  words: Readonly<Record<string, number>>;
  /** Gives up on a page that says nothing. */
  timer: number;
}

const EMPTY_LAYOUT: PreviewLayout = { rects: {}, scrollY: 0, height: 0 };

function sameRect(left: ThemePreviewRect, right: ThemePreviewRect): boolean {
  return left.every((value, index) => value === right[index]);
}

function sameLayout(left: PreviewLayout, right: PreviewLayout): boolean {
  if (left === right) return true;
  if (left.scrollY !== right.scrollY || left.height !== right.height) return false;
  if (left.field?.id !== right.field?.id || left.field?.field !== right.field?.field) return false;
  if (left.field && right.field && !sameRect(left.field.rect, right.field.rect)) return false;
  const ids = Object.keys(left.rects);
  return ids.length === Object.keys(right.rects).length
    && ids.every((id) => right.rects[id] !== undefined && sameRect(left.rects[id]!, right.rects[id]!));
}

function createPreviewVisuals() {
  let snapshot: PreviewVisualSnapshot = { layout: EMPTY_LAYOUT, hovered: null };
  const listeners = new Set<() => void>();
  const publish = (next: PreviewVisualSnapshot) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    setLayout: (layout: PreviewLayout) => {
      if (!sameLayout(snapshot.layout, layout)) publish({ ...snapshot, layout });
    },
    setHovered: (hovered: string | null) => {
      if (hovered !== snapshot.hovered) publish({ ...snapshot, hovered });
    },
  };
}

export function usePreview({ draftRevision, sourceRevision, path, inspector, onSelect, onEditText, onKey }: {
  /** The saved draft revision a session opens on (it then follows every save). */
  draftRevision: number;
  /** A published version to preview instead of the draft. */
  sourceRevision: number | null;
  /** The page to show (with the market's subfolder); null while the editor does not know its address yet. */
  path: string | null;
  inspector: boolean;
  onSelect: (id: string, field?: ThemeTextField) => void;
  onEditText?: (id: string, field: ThemeTextField, rect?: ThemePreviewRect) => void;
  onKey: (key: { key: string; mod: boolean; shift: boolean; alt: boolean }) => void;
}) {
  const queryClient = useQueryClient();
  const [phase, setPhase] = useState<PreviewPhase>("connecting");
  const [origin, setOrigin] = useState<string | null>(null);
  const [frames, setFrames] = useState<PreviewFrame[]>([]);
  const [activeId, setActiveId] = useState<number | null>(null);
  /** The embed page shows the last picture of the page being opened. */
  const [picture, setPicture] = useState(false);
  const [shown, setShown] = useState<ShownPage | null>(null);
  const [visuals] = useState(createPreviewVisuals);
  const visualSource: PreviewVisualSource = visuals;
  const [fieldTarget, setFieldTarget] = useState<PreviewFieldTarget | null>(null);
  const [fieldsEnabled, setFieldsEnabled] = useState(false);
  const [marks, setMarks] = useState<readonly string[]>([]);
  /** Banner sections with no shade: the contrast their words reach on the photo, at the shown size. */
  const [wordsContrast, setWordsContrast] = useState<Readonly<Record<string, number>>>({});
  /** The page is behind the editor: a command had to be sent again. */
  const [behind, setBehind] = useState(false);
  const [failed, setFailed] = useState(false);
  const [resyncAt, setResyncAt] = useState(0);

  const elements = useRef(new Map<number, HTMLIFrameElement>());
  const refs = useRef(new Map<number, (element: HTMLIFrameElement | null) => void>());
  const pages = useRef(new Map<number, Page>());
  const nextId = useRef(1);
  /** The frame on its way up; the shown one's own id when nothing is. */
  const wanted = useRef<number | null>(null);
  const [wantedId, setWantedId] = useState<number | null>(null);
  const want = useCallback((id: number | null) => {
    wanted.current = id;
    setWantedId(id);
  }, []);
  /** Each session or source change makes the work of the last one void. */
  const turn = useRef(0);
  /** Pages that did not answer since the last one that did: one more try, then the merchant is told. */
  const lost = useRef(0);
  const renewTimer = useRef(0);
  const outbox = useRef(new Map<string, Pending>());
  const seq = useRef(0);
  // The global timer functions (not window.*), as test clocks replace them.
  const resendTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const latest = useRef({ inspector, onSelect, onEditText, onKey, activeId, path, draftRevision, sourceRevision });
  latest.current = { inspector, onSelect, onEditText, onKey, activeId: latest.current.activeId, path, draftRevision, sourceRevision };
  const originRef = useRef(origin);
  /** The frames carry a session's cookie. */
  const live = useRef(false);
  /** The session ended under the page: what fails until the next page is up is no failure. */
  const expired = useRef(false);

  const setLayout = useCallback((layout: PreviewLayout) => {
    const previous = visuals.getSnapshot().layout.field;
    const next = layout.field;
    // Only field availability affects editor actions; its moving box belongs to the canvas.
    if (previous?.id !== next?.id || previous?.field !== next?.field) {
      setFieldTarget(next ? { id: next.id, field: next.field } : null);
    }
    visuals.setLayout(layout);
  }, [visuals]);

  // ── Commands ─────────────────────────────────────────────────────────────
  const post = useCallback((id: number | null, command: PreviewCommand, number: number) => {
    const target = id === null ? null : elements.current.get(id)?.contentWindow;
    const to = originRef.current;
    if (id === null || !target || !to || !pages.current.get(id)?.connected) return false;
    target.postMessage({ source: THEME_EDITOR_SOURCE, ...command, seq: number }, to);
    return true;
  }, []);

  /** Unacknowledged commands again, to the shown page. */
  const flush = useCallback((onlyLate: boolean) => {
    const now = Date.now();
    let silent = false;
    for (const pending of outbox.current.values()) {
      if (latest.current.sourceRevision !== null && !VIEW_COMMANDS.has(pending.command.type)) continue;
      const wait = DRAWN_BY_SERVER.has(pending.command.type) ? PREVIEW_RENDER_ACK_TIMEOUT_MS : PREVIEW_ACK_TIMEOUT_MS;
      if (onlyLate && now - pending.sentAt < wait) continue;
      if (pending.next) Object.assign(pending, { command: pending.next, next: undefined, seq: ++seq.current, sends: 0 });
      if (post(latest.current.activeId, pending.command, pending.seq)) {
        pending.sentAt = now;
        pending.sends += 1;
        if (pending.sends > PREVIEW_MAX_SENDS) silent = true;
      }
    }
    return silent;
  }, [post]);

  const settled = useCallback(() => {
    if (resendTimer.current !== null) clearInterval(resendTimer.current);
    resendTimer.current = null;
    setBehind(false);
  }, []);

  const watch = useCallback(() => {
    if (resendTimer.current !== null) return;
    resendTimer.current = setInterval(() => {
      if (outbox.current.size === 0) return settled();
      setBehind([...outbox.current.values()].some((pending) => pending.sends > 1));
      if (flush(true)) {
        // The page answers nothing: load it again; it then gets the unsaved edits.
        outbox.current.clear();
        if (latest.current.path) loadRef.current(latest.current.path);
      }
    }, 200);
  }, [flush, settled]);

  /** Sends to the shown page; kept until acknowledged, and sent again when late. */
  const send = useCallback((command: PreviewCommand) => {
    if (latest.current.sourceRevision !== null && !VIEW_COMMANDS.has(command.type)) return;
    const key = previewCommandKey(command);
    const under = key === null ? undefined : outbox.current.get(key);
    if (under && under.sends > 0 && DRAWN_BY_SERVER.has(command.type)) {
      under.next = command;
      return;
    }
    const number = ++seq.current;
    const sent = post(latest.current.activeId, command, number);
    if (key === null) return;
    outbox.current.set(key, { seq: number, command, sentAt: sent ? Date.now() : 0, sends: sent ? 1 : 0 });
    watch();
  }, [post, watch]);

  // ── Frames ───────────────────────────────────────────────────────────────
  const drop = useCallback((gone: (id: number, page: Page | undefined) => boolean) => {
    for (const [id, page] of pages.current) {
      if (id === latest.current.activeId || !gone(id, page)) continue;
      window.clearTimeout(page.timer);
      pages.current.delete(id);
    }
    // The picture's frame has no page: it goes with the first page shown.
    setFrames((current) => current.filter((frame) => (frame.path === null ? latest.current.activeId === null : pages.current.has(frame.id))));
  }, []);

  /** Brings a drawn page up: the canvas and everything the editor knows of the page change together. */
  const show = useCallback((id: number) => {
    const page = pages.current.get(id);
    if (!page?.shows) return;
    const before = latest.current.activeId;
    const held = before !== null && document.activeElement === elements.current.get(before);
    const leaving = before === null ? undefined : pages.current.get(before);
    want(id);
    latest.current.activeId = id;
    lost.current = 0;
    expired.current = false;
    page.shownAt = Date.now();
    // The page left comes back as it is only if every edit reached it and the merchant did not follow a link away from it.
    const spoiled = leaving !== undefined && (leaving.spoiled || leaving.at !== leaving.path.split("?")[0]
      || [...outbox.current.values()].some((pending) => !VIEW_COMMANDS.has(pending.command.type)));
    outbox.current.clear();
    settled();
    setActiveId(id);
    setPicture(false);
    setPhase("ready");
    setFailed(false);
    setMarks(page.marks);
    setFieldsEnabled(page.fields);
    setWordsContrast(page.words);
    setLayout(page.layout);
    visuals.setHovered(null);
    setShown({ id, path: page.path, at: page.at ?? page.path, shows: page.shows, fresh: !page.seen });
    page.seen = true;
    send({ type: "inspector", on: latest.current.inspector });
    const keep = new Set([...pages.current].filter(([other, each]) => other === id || (each.path !== page.path && !(spoiled && other === before)))
      .sort((left, right) => right[1].shownAt - left[1].shownAt).slice(0, previewPagesMax()).map(([other]) => other));
    drop((other) => !keep.has(other));
    // The keys that worked in the old page work in the new one.
    if (held) requestAnimationFrame(() => elements.current.get(id)?.focus());
  }, [drop, send, setLayout, settled, visuals, want]);

  const openRef = useRef<(fresh?: boolean) => Promise<void>>(async () => undefined);
  /** A frame gave no page. The session may be over: a new one, and the page once more; after that the merchant decides. */
  const giveUp = useCallback((id: number) => {
    const page = pages.current.get(id);
    if (!page || page.connected) return;
    const mattered = wanted.current === id;
    window.clearTimeout(page.timer);
    pages.current.delete(id);
    setFrames((current) => current.filter((frame) => frame.id !== id));
    if (!mattered) return;
    want(latest.current.activeId);
    lost.current += 1;
    if (lost.current === 1) void openRef.current(true);
    else if (latest.current.activeId === null) setPhase("blocked");
    else setFailed(true);
  }, [want]);

  const addPage = useCallback((page: string): number => {
    const id = nextId.current++;
    pages.current.set(id, {
      path: page, at: null, shows: null, connected: false, drawn: false, seen: false, spoiled: false, shownAt: 0,
      marks: [], fields: false, layout: EMPTY_LAYOUT, words: {},
      timer: window.setTimeout(() => giveUp(id), PREVIEW_HELLO_TIMEOUT_MS),
    });
    setFrames((current) => [...current, { id, src: new URL(page, originRef.current!).toString(), path: page }]);
    return id;
  }, [giveUp]);

  /** Draws the page anew under the shown one, in place of any other frame of it. */
  const load = useCallback((page: string) => {
    drop((_id, each) => each?.path === page);
    want(addPage(page));
  }, [addPage, drop, want]);
  const loadRef = useRef(load);
  loadRef.current = load;

  /** Shows the page: the frame that has it already, or a new one. */
  const go = useCallback((page: string) => {
    const [id, kept] = [...pages.current].find(([, each]) => each.path === page) ?? [];
    if (id === undefined || !kept) return load(page);
    want(id);
    if (kept.drawn && id !== latest.current.activeId) show(id);
  }, [load, show, want]);

  /**
   * Draws pages the merchant may open next, behind the shown one. They take
   * the places of the oldest pages, never that of the one he just came from.
   */
  const prepare = useCallback((addresses: readonly string[]) => {
    const active = latest.current.activeId;
    if (active === null || !live.current) return;
    for (const address of addresses) {
      if ([...pages.current.values()].some((each) => each.path === address)) continue;
      const others = [...pages.current].filter(([id]) => id !== active && id !== wanted.current).sort(([, left], [, right]) => left.shownAt - right.shownAt);
      const [last] = others.filter(([, each]) => each.shownAt > 0).at(-1) ?? [];
      const oldest = others.find(([id, each]) => id !== last && !addresses.includes(each.path))?.[0];
      if (pages.current.size >= previewPagesMax()) {
        if (oldest === undefined) return;
        drop((id) => id === oldest);
      }
      addPage(address);
    }
  }, [addPage, drop]);

  // ── Session ──────────────────────────────────────────────────────────────
  /** The session is renewed behind the canvas before it ends; in a tab nobody looks at, by the next page that asks for it. */
  const keepAlive = useCallback((until: number) => {
    window.clearTimeout(renewTimer.current);
    renewTimer.current = window.setTimeout(() => {
      if (document.hidden) return;
      const { sourceRevision: source, draftRevision: revision } = latest.current;
      void previewSession(queryClient, { source, draftRevision: revision, fresh: true }).then((next) => keepAlive(next.until), () => undefined);
    }, Math.max(0, until - Date.now() - PREVIEW_SESSION_MARGIN_MS));
  }, [queryClient]);

  /** Opens the session for what the editor previews, then its page. The canvas keeps what it shows until that page is up. */
  const open = useCallback(async (fresh = false) => {
    const mine = ++turn.current;
    const over = () => mine !== turn.current;
    live.current = false;
    if (latest.current.activeId === null) setPhase("connecting");
    try {
      const storefront = await storefrontOrigin(queryClient);
      if (over()) return;
      originRef.current = storefront;
      setOrigin(storefront);
      // The last picture of the page, while the session and the page are on their way.
      const { path: page, sourceRevision: source, draftRevision: revision } = latest.current;
      if (latest.current.activeId === null && page) {
        const src = `${storefront}${THEME_PREVIEW_EMBED_PATH}#${encodeURIComponent(page)}`;
        setFrames((current) => (current.some((frame) => frame.path === null) ? current : [{ id: nextId.current++, src, path: null }, ...current]));
      }
      if (source === null && revision === 0) return; // No draft to show yet: its first save opens the session.
      const session = await previewSession(queryClient, { source, draftRevision: revision, fresh });
      if (over()) return;
      live.current = true;
      keepAlive(session.until);
      if (latest.current.path) load(latest.current.path);
    } catch (error) {
      if (over()) return;
      if (latest.current.activeId === null) setPhase(error instanceof PreviewSessionError ? error.reason : "failed");
      else setFailed(true);
    }
  }, [queryClient, keepAlive, load]);
  openRef.current = open;

  // The draft and each published version have a session of their own; nothing drawn from the last one comes back.
  const hasDraft = draftRevision > 0;
  useEffect(() => {
    drop(() => true);
    outbox.current.clear();
    lost.current = 0;
    void open();
  }, [open, drop, sourceRevision, hasDraft]);

  useEffect(() => {
    if (path && live.current) go(path);
  }, [path, go]);

  useEffect(() => {
    if (!origin) return;
    const receive = (event: MessageEvent) => {
      const id = [...elements.current].find(([, element]) => element.contentWindow === event.source)?.[0];
      if (id === undefined || !isTrustedThemeEditorEvent(event, { origin, source: elements.current.get(id)!.contentWindow })) return;
      const message = readThemePreviewMessage(event.data);
      if (!message) return;
      const active = latest.current.activeId;
      if (message.type === "picture") {
        if (active === null) setPicture(true);
        return;
      }
      const page = pages.current.get(id);
      if (!page) return;
      switch (message.type) {
        case "hello": {
          const { sourceRevision: source } = latest.current;
          // The cookie holds another document's session (another tab previews a version).
          if (source === null ? message.shows.kind !== "draft" : message.shows.kind !== "version" || message.shows.revision !== source) {
            page.connected = false;
            return giveUp(id);
          }
          window.clearTimeout(page.timer);
          page.connected = true;
          page.shows = message.shows;
          page.seen = false;
          const from = active === null ? undefined : pages.current.get(active);
          // The same page drawn anew opens where the shown one is.
          const scrollY = id !== active && from?.path === page.path && from.at === message.path ? from.layout.scrollY : null;
          elements.current.get(id)!.contentWindow!.postMessage({ source: THEME_EDITOR_SOURCE, type: "connect", inspector: latest.current.inspector, scrollY }, origin);
          break;
        }
        case "ready":
          Object.assign(page, { at: message.path, marks: message.marks, fields: message.fields === 1, words: {} });
          if (id !== active || !page.shows) break;
          // The merchant went to another page inside the frame.
          setMarks(message.marks);
          setWordsContrast({});
          setFieldsEnabled(page.fields);
          setFailed(false);
          setShown({ id, path: page.path, at: message.path, shows: page.shows, fresh: true });
          page.seen = true;
          flush(false);
          break;
        case "drawn":
          page.drawn = true;
          if (id === wanted.current && id !== active) show(id);
          break;
        case "layout":
          page.layout = { rects: message.rects, scrollY: message.scrollY, height: message.height, field: message.field };
          if (id === active) setLayout(page.layout);
          break;
        case "words":
          page.words = message.ratios;
          if (id === active) setWordsContrast(message.ratios);
          break;
        case "expired":
          expired.current = true;
          void open(true);
          break;
        case "ack": {
          if (id !== active) break;
          for (const [key, pending] of outbox.current) {
            if (pending.seq !== message.seq) continue;
            outbox.current.delete(key);
            if (message.status === "failed" && !expired.current) setFailed(true);
            else if (!message.status && DRAWN_BY_SERVER.has(pending.command.type)) setFailed(false);
            if (pending.next) send(pending.next);
            else if (message.status === "stale") setResyncAt((value) => value + 1);
          }
          if (outbox.current.size === 0) settled();
          if (message.marks) {
            page.marks = message.marks;
            setMarks(message.marks);
          }
          break;
        }
        // Keep the last canvas on an explicit failure; the merchant can retry (an ended session renews by itself).
        case "render-failed":
          if (id === active && !expired.current) setFailed(true);
          break;
        case "hover":
          if (id === active) visuals.setHovered(message.id);
          break;
        case "select":
          if (id === active) latest.current.onSelect(message.id, message.field);
          break;
        case "edit-text":
          if (id === active) latest.current.onEditText?.(message.id, message.field, message.rect);
          break;
        case "key":
          if (id === active) latest.current.onKey(message);
          break;
        // The embed page speaks through the frame that opened the session (preview-session.ts).
        case "embed":
        case "session":
          break;
      }
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [origin, open, flush, giveUp, send, setLayout, settled, show, visuals]);

  // The inspector follows the toggle.
  useEffect(() => {
    send({ type: "inspector", on: inspector });
    if (!inspector) visuals.setHovered(null);
  }, [inspector, send, visuals]);

  useEffect(() => () => {
    turn.current += 1;
    window.clearTimeout(renewTimer.current);
    for (const page of pages.current.values()) window.clearTimeout(page.timer);
    if (resendTimer.current !== null) clearInterval(resendTimer.current);
  }, []);

  /**
   * One ref callback per frame for its whole life: React calls it with null
   * only when the frame leaves (a new callback each render would detach and
   * forget the connected frame on every re-render).
   */
  const register = useCallback((id: number) => {
    let callback = refs.current.get(id);
    if (!callback) {
      // Records the element only. React also calls a ref with null when the
      // same iframe detaches and re-attaches during a render, so null must not
      // forget the frame: it leaves only when `frames` drops it (the effect
      // below). Forgetting here made every later command a no-op.
      callback = (element: HTMLIFrameElement | null) => {
        if (element) elements.current.set(id, element);
      };
      refs.current.set(id, callback);
    }
    return callback;
  }, []);

  // A frame is gone once `frames` no longer lists it: drop its element and ref callback.
  useEffect(() => {
    const live = new Set(frames.map((frame) => frame.id));
    for (const id of [...refs.current.keys()]) {
      if (live.has(id)) continue;
      elements.current.delete(id);
      refs.current.delete(id);
    }
  }, [frames]);

  return {
    phase,
    origin,
    frames,
    activeId,
    /** Nothing is drawn yet, but the last picture of the page is on the canvas. */
    picture: activeId === null && picture,
    /** The page on the canvas and what it was drawn from; null until the first one is up. */
    shown,
    visuals: visualSource,
    fieldTarget,
    fieldsEnabled,
    marks,
    wordsContrast,
    behind,
    failed,
    resyncAt,
    /** Another page (or this one anew) is on its way up behind the shown one. */
    loading: wantedId !== activeId,
    send,
    /** A frame's document arrived: one without the bridge is no page of the preview. */
    onFrameLoad: useCallback((id: number) => {
      const page = pages.current.get(id);
      if (page && !page.connected) window.setTimeout(() => giveUp(id), PREVIEW_HELLO_AFTER_LOAD_MS);
    }, [giveUp]),
    prepare,
    /** The shown page drawn anew from the saved draft; `everywhere`: the others too, when they are next asked for. */
    reload: useCallback((everywhere = true) => {
      if (everywhere) drop(() => true);
      if (latest.current.path && live.current) load(latest.current.path);
    }, [drop, load]),
    /** What the editor changed in the shown page did not all reach it: it does not come back as it is. */
    spoil: useCallback(() => {
      const page = pages.current.get(latest.current.activeId ?? 0);
      if (page) page.spoiled = true;
    }, []),
    retry: useCallback(() => {
      lost.current = 0;
      void open(true);
    }, [open]),
    register,
  };
}

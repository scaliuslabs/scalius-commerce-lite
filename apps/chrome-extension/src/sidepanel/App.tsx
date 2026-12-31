import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { History } from "./History";
import { Markdown } from "./Markdown";
import { ArrowUp, ChevronDown, Download, ExternalLink, FileText, History as HistoryIcon, Image, Loader2, LogOut, MessageSquarePlus, Paperclip, Square, Wrench, X } from "lucide-react";
import {
  approvalUrls,
  isArtifactLink,
  repairHistory,
  runAgentTurn,
  systemPrompt,
  toOpenAiTools,
  trimHistory,
  type ChatMessage,
  type ToolCall,
  type ToolLink,
  type ToolOutcome,
} from "../lib/agent";
import { fetchStoreOrigins, normalizeApiOrigin, originPattern, signIn, SignedOutError } from "../lib/auth";
import { deletePastChat, openPastChat, pastChats, removeConnection, startNewChat, sweepChats } from "../lib/history";
import { callModel, fetchArtifact, listModels, openMcpSession, saveAsDownload, sendUploadPart, type McpSession, type ModelChoice } from "../lib/mcp";
import { MAX_PHOTOS, PHOTO_ACCEPT, photoProblem, splitPhotos, uploadPhoto, withPhotos, type AttachedPhoto } from "../lib/photos";
import {
  chatId,
  chatIdKey,
  chatKey,
  clearOffer,
  holdChat,
  offerKey,
  readChat,
  readConnections,
  readOffer,
  saveChat,
  savedChatId,
  storeAt,
  type StoreConnection,
} from "../lib/storage";
import {
  attachFiles,
  FILE_ACCEPT,
  fileProblem,
  MAX_FILES,
  openWorkspace,
  outputFiles,
  shellRequest,
  splitFiles,
  withFiles,
  WORKSPACE_TOOLS,
} from "../lib/workspace";
import { readSavedFile, type FileInfo } from "../lib/workspace-store";

const button = "inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 font-medium disabled:opacity-50";
const primary = `${button} bg-neutral-900 text-white hover:bg-neutral-700 dark:bg-white dark:text-neutral-900 dark:hover:bg-neutral-200`;
const quiet = `${button} text-neutral-600 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800`;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The tab this panel belongs to: the one in front when it opened. */
const ownTab = chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => tab);

export function App() {
  const [connections, setConnections] = useState<StoreConnection[] | null>(null);
  // The store of the tab's page, until staff pick another one in this panel.
  const [active, setActive] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [offer, setOffer] = useState<string | undefined>();

  const reload = useCallback(async () => {
    const tab = await ownTab;
    const [all, offered] = await Promise.all([readConnections(), tab?.id === undefined ? undefined : readOffer(tab.id)]);
    setConnections(all);
    setOffer(offered);
    setActive((current) => {
      if (all.some((store) => store.apiOrigin === current)) return current;
      return (storeAt(all, tab?.url) ?? all[0])?.apiOrigin ?? null;
    });
  }, []);

  useEffect(() => void sweepChats().catch(() => undefined), []);

  useEffect(() => {
    void reload();
    // The page offers its store after the panel opens; stores are connected, refreshed and removed elsewhere too.
    const onChange = (changes: Record<string, chrome.storage.StorageChange>) => void ownTab.then((tab) => {
      if (Object.keys(changes).some((key) => key.startsWith("store:") || (tab?.id !== undefined && key === offerKey(tab.id)))) void reload();
    });
    chrome.storage.onChanged.addListener(onChange);
    return () => chrome.storage.onChanged.removeListener(onChange);
  }, [reload]);

  async function dropOffer() {
    setAdding(false);
    const tab = await ownTab;
    if (tab?.id !== undefined) await clearOffer(tab.id);
    await reload();
  }

  if (connections === null) return null;
  const store = connections.find((connection) => connection.apiOrigin === active);
  if (!store || adding || offer !== undefined) {
    return (
      <ConnectView
        key={offer}
        offered={offer}
        canCancel={connections.length > 0}
        onCancel={() => void dropOffer()}
        onConnected={async (apiOrigin) => {
          setActive(apiOrigin);
          await dropOffer();
        }}
      />
    );
  }
  return (
    <ChatView
      key={store.apiOrigin}
      store={store}
      stores={connections}
      onSwitch={setActive}
      onAdd={() => setAdding(true)}
      onDisconnect={async () => {
        await removeConnection(store.apiOrigin);
        await reload();
      }}
    />
  );
}

function ConnectView({ offered, canCancel, onCancel, onConnected }: {
  /** The address the page behind the panel gave: shown for the staff member to check, never connected by itself. */
  offered: string | undefined;
  canCancel: boolean;
  onCancel: () => void;
  onConnected: (apiOrigin: string) => Promise<void>;
}) {
  const [address, setAddress] = useState(offered ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function connect(event: FormEvent) {
    event.preventDefault();
    setError(null);
    const apiOrigin = normalizeApiOrigin(address);
    if (!apiOrigin) {
      setError("Enter the store's API address, for example https://api.yourstore.com");
      return;
    }
    setBusy(true);
    try {
      const origins = await fetchStoreOrigins(apiOrigin);
      // One question for the store's own hosts, soon enough after the click to count as part of it.
      const hosts = [apiOrigin, origins.dashboardOrigin, origins.storefrontOrigin].filter((origin) => origin !== null);
      if (!(await chrome.permissions.request({ origins: [...new Set(hosts.map(originPattern))] }))) {
        throw new Error("The chat needs access to your store's API, dashboard and storefront to open there.");
      }
      await signIn(apiOrigin, origins);
      await onConnected(apiOrigin);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="flex h-full flex-col justify-center gap-5 p-6">
      <div className="flex flex-col gap-1.5">
        <h1 className="text-lg font-semibold">Chat with your store</h1>
        <p className="text-neutral-600 dark:text-neutral-400">
          {offered
            ? "Check that this is your store's API address, then connect."
            : "Paste your store's API address. It is in your dashboard: the chat button next to search, or Settings → AI access."}{" "}
          You sign in with your staff account, and the chat can do only what that
          access allows.
        </p>
      </div>
      <form onSubmit={(event) => void connect(event)} className="flex flex-col gap-3">
        <label className="flex flex-col gap-1.5">
          <span className="font-medium">Store API address</span>
          <input
            value={address}
            onChange={(event) => setAddress(event.target.value)}
            placeholder="https://api.yourstore.com"
            dir="ltr"
            autoFocus
            className="rounded-lg border border-neutral-300 bg-transparent px-3 py-2 outline-none focus:border-neutral-900 dark:border-neutral-700 dark:focus:border-neutral-300"
          />
        </label>
        {error ? <p role="alert" className="text-red-700 dark:text-red-400">{error}</p> : null}
        <div className="flex gap-2">
          <button type="submit" disabled={busy} className={primary}>
            {busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}
            {busy ? "Signing in…" : "Connect"}
          </button>
          {canCancel ? <button type="button" onClick={onCancel} className={quiet}>Cancel</button> : null}
        </div>
      </form>
    </main>
  );
}

type SessionState =
  | { kind: "loading" }
  | { kind: "ready"; session: McpSession; models: ModelChoice[]; defaultModel: string }
  | { kind: "signed-out" }
  | { kind: "error"; message: string };

function ChatView({ store, stores, onSwitch, onAdd, onDisconnect }: {
  store: StoreConnection;
  stores: StoreConnection[];
  onSwitch: (apiOrigin: string) => void;
  onAdd: () => void;
  onDisconnect: () => Promise<void>;
}) {
  const [state, setState] = useState<SessionState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [model, setModel] = useState<string>("");
  const [streaming, setStreaming] = useState("");
  const [running, setRunning] = useState<AbortController | null>(null);
  const [turnError, setTurnError] = useState<string | null>(null);
  // Links and one-time secrets by tool call: for this open panel only, never saved.
  const [outcomes, setOutcomes] = useState<ReadonlyMap<string, ToolOutcome>>(new Map());
  /** The files the chat made for the staff member. */
  const [files, setFiles] = useState<FileInfo[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  // Counts the chats shown: a turn of an earlier one writes nothing into this one.
  const chat = useRef(0);
  const [shown, setShown] = useState(0);

  /** Shows another chat than before: a new one, or a past one. */
  const switchTo = useCallback((next: ChatMessage[]) => {
    chat.current += 1;
    setShown(chat.current);
    setMessages(next);
    setOutcomes(new Map());
    setFiles([]);
    setTurnError(null);
  }, []);

  // Reopen the session on sign-in or sign-out only: a refreshed token (written
  // to storage by the worker) must not tear down a session mid-turn.
  const signedIn = store.tokens !== null;
  useEffect(() => {
    if (!signedIn) {
      setState({ kind: "signed-out" });
      return;
    }
    let cancelled = false;
    let opened: McpSession | null = null;
    setState({ kind: "loading" });
    void (async () => {
      try {
        const [session, offered, saved] = await Promise.all([
          openMcpSession(store.apiOrigin),
          listModels(store.apiOrigin),
          Promise.all([readChat(store.apiOrigin), chrome.storage.local.get("model")]),
        ]);
        opened = session;
        if (cancelled) return void session.close();
        const [{ messages: current }, settings] = saved;
        setMessages(repairHistory(current));
        const remembered = settings.model as string | undefined;
        setModel(offered.models.some((choice) => choice.id === remembered) ? remembered! : offered.defaultModel);
        setState({ kind: "ready", session, models: offered.models, defaultModel: offered.defaultModel });
      } catch (error) {
        if (cancelled) return;
        setState(error instanceof SignedOutError ? { kind: "signed-out" } : { kind: "error", message: errorText(error) });
      }
    })();
    return () => {
      cancelled = true;
      void opened?.close();
    };
  }, [store.apiOrigin, signedIn, attempt]);

  const showFiles = useCallback(async () => {
    const thisChat = chat.current;
    const id = await savedChatId(store.apiOrigin);
    const made = id ? await outputFiles(id) : [];
    if (chat.current === thisChat) setFiles(made);
  }, [store.apiOrigin]);
  // Also after each saved message, so files another panel's turn made show here too.
  useEffect(() => void showFiles().catch(() => undefined), [showFiles, messages]);

  // Another panel's turn in this chat (the storefront's tab, the dashboard's tab) shows here as it is saved.
  useEffect(() => {
    const onChange = (changes: Record<string, chrome.storage.StorageChange>) => {
      const change = changes[chatKey(store.apiOrigin)];
      const id = changes[chatIdKey(store.apiOrigin)];
      // A first message gives its chat an id by itself; a new or a past chat replaces both, or an id that was there.
      if (id?.oldValue !== undefined || (id && change) || (change && change.newValue === undefined)) {
        // Another chat, picked in any panel, ends the old one's turn, which writes nothing more.
        chat.current += 1;
        running?.abort();
        void readChat(store.apiOrigin).then(({ messages: next }) => switchTo(repairHistory(next)));
      } else if (change && !running) setMessages(change.newValue as ChatMessage[]);
    };
    chrome.storage.local.onChanged.addListener(onChange);
    return () => chrome.storage.local.onChanged.removeListener(onChange);
  }, [store.apiOrigin, running, switchTo]);

  const tools = useMemo(() => (state.kind === "ready" ? [...toOpenAiTools(state.session.tools), ...WORKSPACE_TOOLS] : []), [state]);

  // A photo uploaded before its message failed to send keeps its id for the next try.
  const uploaded = useRef(new WeakMap<File, AttachedPhoto>());
  // The same for a file already in the workspace, for as long as the chat is the same.
  const attached = useRef<{ chat: number; paths: WeakMap<File, string> }>({ chat: 0, paths: new WeakMap() });

  /** Uploads the photos, saves the files, then starts the turn; false when the message was not sent and stays in the composer. */
  async function send(text: string, chosen: File[]): Promise<boolean> {
    if (state.kind !== "ready" || running) return false;
    const controller = new AbortController();
    setRunning(controller);
    setTurnError(null);
    const release = await holdChat(store.apiOrigin);
    if (!release) {
      setTurnError("This chat is answering in another tab. Wait for it to finish, or stop it there.");
      setRunning(null);
      return false;
    }
    const photos: AttachedPhoto[] = [];
    const documents = chosen.filter((file) => photoProblem(file) !== null);
    for (const file of chosen.filter((entry) => !documents.includes(entry))) {
      try {
        const photo = uploaded.current.get(file)
          ?? await uploadPhoto(file, {
            callTool: state.session.callTool,
            sendPart: (...part) => sendUploadPart(store.apiOrigin, ...part),
          }, controller.signal);
        uploaded.current.set(file, photo);
        photos.push(photo);
      } catch (error) {
        if (!controller.signal.aborted) {
          if (error instanceof SignedOutError) setState({ kind: "signed-out" });
          else setTurnError(`Couldn't upload ${file.name}: ${errorText(error)}`);
        }
        release();
        setRunning(null);
        return false;
      }
    }
    let paths: string[] = [];
    try {
      if (attached.current.chat !== chat.current) attached.current = { chat: chat.current, paths: new WeakMap() };
      const known = attached.current.paths;
      const fresh = documents.filter((file) => !known.has(file));
      const saved = fresh.length ? await attachFiles(await chatId(store.apiOrigin), fresh) : [];
      fresh.forEach((file, index) => known.set(file, saved[index]!));
      paths = documents.map((file) => known.get(file)!);
    } catch (error) {
      setTurnError(`Couldn't attach the files: ${errorText(error)}`);
      controller.abort();
    }
    if (controller.signal.aborted) {
      release();
      setRunning(null);
      return false;
    }
    void runTurn(state.session, controller, withFiles(withPhotos(text, photos), paths)).finally(release);
    return true;
  }

  async function runTurn(session: McpSession, controller: AbortController, content: string) {
    const user: ChatMessage = { role: "user", content };
    let history = [...repairHistory(messages), user]; // another panel may have closed mid-turn
    const thisChat = chat.current;
    // Saved as it grows: closing the panel mid-turn loses no finished step.
    const show = () => {
      if (chat.current !== thisChat) return;
      setMessages(history);
      void saveChat(store.apiOrigin, trimHistory(history));
    };
    show();
    let workspace: ReturnType<typeof openWorkspace> | null = null;
    try {
      const shell = workspace = openWorkspace(await chatId(store.apiOrigin), {
        callTool: session.callTool,
        isFile: (link) => isArtifactLink(store.apiOrigin, link.uri),
        fetchFile: async (link, signal) => new Uint8Array(await (await fetchArtifact(store.apiOrigin, link, signal)).arrayBuffer()),
      });
      await runAgentTurn({
        messages: [{ role: "system", content: systemPrompt(store.label, session.instructions) }, ...history.slice(0, -1), user],
        tools,
        model,
        signal: controller.signal,
        callModel: (body, signal) => callModel(store.apiOrigin, body, signal),
        callTool: async (name, args, signal) => {
          const request = shellRequest(name, args);
          return request ? shell.run(request, signal) : session.callTool(name, args, signal);
        },
        onEvent: (event) => {
          if (chat.current !== thisChat) return;
          if (event.type === "text") setStreaming((current) => current + event.text);
          if (event.type === "tool-end" && (event.outcome.links || event.outcome.secret)) {
            setOutcomes((current) => new Map(current).set(event.callId, event.outcome));
          }
          if (event.type === "message") {
            history = [...history, event.message];
            show();
            setStreaming("");
          }
        },
      });
    } catch (error) {
      if (!controller.signal.aborted) {
        if (error instanceof SignedOutError) setState({ kind: "signed-out" });
        else setTurnError(errorText(error));
      }
    } finally {
      workspace?.close();
      setStreaming("");
      setRunning(null);
    }
  }

  async function newChat() {
    chat.current += 1; // the turn it ends writes nothing more
    running?.abort();
    setHistoryOpen(false);
    try {
      await startNewChat(store.apiOrigin);
      switchTo([]);
    } catch (error) {
      setTurnError(`Couldn't keep this chat, so it stays open: ${errorText(error)}`);
    }
  }

  const loadHistory = useCallback(() => pastChats(store.apiOrigin), [store.apiOrigin]);

  async function openPast(id: string) {
    running?.abort();
    // This panel's turn was just stopped: it ends with what it had done saved.
    const release = await holdChat(store.apiOrigin, running ? 5_000 : 0);
    if (!release) throw new Error("The open chat is answering in another tab. Wait for it to finish, or stop it there.");
    try {
      switchTo(await openPastChat(store.apiOrigin, id));
      setHistoryOpen(false);
    } finally {
      release();
    }
  }

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-1 border-b border-neutral-200 px-2 py-1.5 dark:border-neutral-800">
        <label className="relative min-w-0 flex-1">
          <span className="sr-only">Store</span>
          <select
            value={store.apiOrigin}
            onChange={(event) => (event.target.value === "+" ? onAdd() : onSwitch(event.target.value))}
            className="w-full appearance-none truncate rounded-lg bg-transparent py-1.5 ps-2 pe-6 font-semibold hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            {stores.map((entry) => <option key={entry.apiOrigin} value={entry.apiOrigin}>{entry.label}</option>)}
            <option value="+">Connect another store…</option>
          </select>
          <ChevronDown className="pointer-events-none absolute end-1.5 top-2 size-4" aria-hidden />
        </label>
        <button type="button" onClick={() => void newChat()} className={quiet} aria-label="New chat" title="New chat">
          <MessageSquarePlus className="size-4" aria-hidden />
        </button>
        <button type="button" onClick={() => setHistoryOpen((open) => !open)} aria-expanded={historyOpen} className={`${quiet} aria-expanded:bg-neutral-100 dark:aria-expanded:bg-neutral-800`} aria-label="History" title="History">
          <HistoryIcon className="size-4" aria-hidden />
        </button>
        <button type="button" onClick={() => void onDisconnect()} className={quiet} aria-label="Disconnect this store" title="Disconnect this store">
          <LogOut className="size-4" aria-hidden />
        </button>
      </header>

      <div className="relative min-h-0 flex-1">
        <div className="flex h-full flex-col" inert={historyOpen}>
          {state.kind === "loading" ? (
            <Centered><Loader2 className="size-5 animate-spin" aria-label="Connecting" /></Centered>
          ) : state.kind === "signed-out" ? (
            <Centered>
              <p>Your sign-in to {store.label} ended.</p>
              <SignInAgain store={store} />
            </Centered>
          ) : state.kind === "error" ? (
            <Centered>
              <p role="alert">{state.message}</p>
              <button type="button" className={primary} onClick={() => setAttempt((count) => count + 1)}>Try again</button>
            </Centered>
          ) : (
            <>
              <Transcript key={shown} messages={messages} streaming={streaming} running={running !== null} store={store} outcomes={outcomes} error={turnError} />
              <OutputFiles files={files} read={async (path) => {
                const id = await savedChatId(store.apiOrigin);
                return id ? readSavedFile(id, path) : null;
              }} />
              <Composer
                running={running !== null}
                onSend={send}
                onStop={() => running?.abort()}
                models={state.models}
                model={model}
                onModel={(id) => {
                  setModel(id);
                  void chrome.storage.local.set({ model: id });
                }}
              />
            </>
          )}
        </div>
        {historyOpen ? (
          <History
            load={loadHistory}
            onOpen={openPast}
            onDelete={(id) => deletePastChat(store.apiOrigin, id)}
            onClose={() => setHistoryOpen(false)}
          />
        ) : null}
      </div>
    </div>
  );
}

function Centered({ children }: { children: ReactNode }) {
  return <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">{children}</div>;
}

function SignInAgain({ store }: { store: StoreConnection }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <button
        type="button"
        disabled={busy}
        className={primary}
        onClick={() => {
          setBusy(true);
          setError(null);
          signIn(store.apiOrigin, store).catch((caught: unknown) => setError(errorText(caught))).finally(() => setBusy(false));
        }}
      >
        {busy ? "Signing in…" : "Sign in again"}
      </button>
      {error ? <p role="alert" className="text-red-700 dark:text-red-400">{error}</p> : null}
    </>
  );
}

function Transcript({ messages, streaming, running, store, outcomes, error }: {
  messages: ChatMessage[];
  streaming: string;
  running: boolean;
  store: StoreConnection;
  outcomes: ReadonlyMap<string, ToolOutcome>;
  error: string | null;
}) {
  // Follows the answer as it streams, until the reader scrolls up; scrolling
  // back to the end, or sending a message, follows again.
  const scroller = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const lastTop = useRef(0);
  function onScroll() {
    const { scrollTop, scrollHeight, clientHeight } = scroller.current!;
    const left = scrollHeight - clientHeight - scrollTop;
    if (scrollTop < lastTop.current && left > 2) following.current = false;
    else if (left < 24) following.current = true;
    lastTop.current = scrollTop;
  }
  useEffect(() => {
    if (messages.at(-1)?.role === "user" && !streaming) following.current = true;
    const box = scroller.current;
    if (box && following.current) box.scrollTop = box.scrollHeight;
  }, [messages, streaming]);
  const results = useMemo(() => {
    const byId = new Map<string, string>();
    for (const message of messages) if (message.role === "tool") byId.set(message.tool_call_id, message.content);
    return byId;
  }, [messages]);

  return (
    <div ref={scroller} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto px-3 py-4" aria-live="polite">
      {messages.length === 0 && !running ? (
        <div className="flex flex-col gap-1 pt-10 text-center text-neutral-500">
          <p className="font-medium text-neutral-700 dark:text-neutral-300">Ask about your store</p>
          <p>"What sold best this week?" · "Which products are low on stock?" · "Create a 10% code for Eid"</p>
        </div>
      ) : null}
      <div className="flex flex-col gap-3">
        {messages.map((message, index) => {
          if (message.role === "user") {
            return <UserMessage key={index} content={message.content} />;
          }
          if (message.role !== "assistant") return null;
          return (
            <div key={index} className="flex flex-col gap-2">
              {message.content ? <Markdown text={message.content} /> : null}
              {message.tool_calls?.map((call) => (
                <ToolCard key={call.id} call={call} result={results.get(call.id)} outcome={outcomes.get(call.id)} store={store} />
              ))}
            </div>
          );
        })}
        {streaming ? <Markdown text={streaming} /> : null}
        {running && !streaming ? <Loader2 className="size-4 animate-spin text-neutral-500" aria-label="Working" /> : null}
        {error ? <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-red-800 dark:bg-red-950 dark:text-red-300">{error}</p> : null}
      </div>
    </div>
  );
}

function UserMessage({ content }: { content: string }) {
  const { text: words, files } = splitFiles(content);
  const { text, photos } = splitPhotos(words);
  return (
    <div className="ms-8 flex flex-col gap-1.5 self-end rounded-2xl bg-neutral-100 px-3 py-2 dark:bg-neutral-800">
      {text ? <p className="whitespace-pre-wrap">{text}</p> : null}
      {photos.map((photo) => (
        <p key={photo.mediaId} className="flex items-center gap-1.5 text-xs text-neutral-600 dark:text-neutral-400">
          <Image className="size-3.5 shrink-0" aria-hidden /> <span className="break-all">{photo.filename}</span>
        </p>
      ))}
      {files.map((path) => (
        <p key={path} className="flex items-center gap-1.5 text-xs text-neutral-600 dark:text-neutral-400">
          <FileText className="size-3.5 shrink-0" aria-hidden /> <span className="break-all">{path.split("/").at(-1)}</span>
        </p>
      ))}
    </div>
  );
}

function ToolCard({ call, result, outcome, store }: { call: ToolCall; result?: string; outcome?: ToolOutcome; store: StoreConnection }) {
  // Only links into this store's own dashboard: buyer text in a result cannot add one.
  const inDashboard = (url: string) => URL.canParse(url) && new URL(url).origin === store.dashboardOrigin;
  const approvals = result ? approvalUrls(result).filter(inDashboard) : [];
  const steps = outcome?.links?.filter((link) => inDashboard(link.uri)) ?? [];
  const files = outcome?.links?.filter((link) => isArtifactLink(store.apiOrigin, link.uri)) ?? [];
  const failed = result?.startsWith("Error:");
  return (
    <div className="flex flex-col gap-2">
      <details className="rounded-lg border border-neutral-200 text-xs dark:border-neutral-800">
        <summary className="flex cursor-pointer items-center gap-1.5 px-2.5 py-1.5 text-neutral-600 dark:text-neutral-400">
          {result === undefined ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Wrench className="size-3.5" aria-hidden />}
          <span className="font-mono">{call.function.name}</span>
          {failed ? <span className="text-red-700 dark:text-red-400">failed</span> : null}
        </summary>
        <div className="flex flex-col gap-2 border-t border-neutral-200 p-2.5 dark:border-neutral-800">
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono">{call.function.arguments || "{}"}</pre>
          {result !== undefined ? (
            <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-all font-mono text-neutral-600 dark:text-neutral-400">{result}</pre>
          ) : null}
        </div>
      </details>
      {approvals.map((url) => (
        <a key={url} href={url} target="_blank" rel="noreferrer" className={`${primary} self-start`}>
          Review and approve in the dashboard <ExternalLink className="size-3.5" aria-hidden />
        </a>
      ))}
      {steps.map((link) => (
        <a key={link.uri} href={link.uri} target="_blank" rel="noreferrer" className={`${primary} self-start`}>
          {link.name} <ExternalLink className="size-3.5" aria-hidden />
        </a>
      ))}
      {files.map((link) => <FileButton key={link.uri} apiOrigin={store.apiOrigin} link={link} />)}
      {outcome?.secret ? (
        <div className="flex flex-col gap-1 rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-950 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
          <p className="font-medium">Copy this now. It is shown once, and the model does not see it.</p>
          <pre className="max-h-60 select-all overflow-auto whitespace-pre-wrap break-all font-mono">{outcome.secret}</pre>
        </div>
      ) : null}
    </div>
  );
}

function FileButton({ apiOrigin, link }: { apiOrigin: string; link: ToolLink }) {
  const [state, setState] = useState<"ready" | "busy" | "done">("ready");
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <button
        type="button"
        disabled={state !== "ready"}
        className={`${primary} self-start`}
        onClick={() => {
          setState("busy");
          fetchArtifact(apiOrigin, link).then((file) => saveAsDownload(link.name, file)).catch((caught: unknown) => setError(errorText(caught))).finally(() => setState("done"));
        }}
      >
        {state === "done" && !error ? "Downloaded" : "Download"} {link.name} <Download className="size-3.5" aria-hidden />
      </button>
      {error ? <p role="alert" className="text-red-700 dark:text-red-400">{error}</p> : null}
    </>
  );
}

/** The files the chat made: a download button for each, for as long as the chat lasts. */
function OutputFiles({ files, read }: { files: FileInfo[]; read: (path: string) => Promise<Uint8Array<ArrayBuffer> | null> }) {
  const [error, setError] = useState<string | null>(null);
  if (files.length === 0) return null;
  return (
    <div className="flex max-h-28 flex-col gap-1 overflow-y-auto border-t border-neutral-200 px-3 py-2 dark:border-neutral-800">
      <ul className="flex flex-wrap gap-1.5" aria-label="Files from this chat">
        {files.map(({ path }) => {
          const name = path.split("/").at(-1)!;
          return (
            <li key={path} className="max-w-full">
              <button
                type="button"
                title={path}
                aria-label={`Download ${name}`}
                className={`${quiet} max-w-full border border-neutral-200 px-2! py-1! text-xs dark:border-neutral-800`}
                onClick={() => {
                  setError(null);
                  read(path).then((bytes) => {
                    if (!bytes) throw new Error("This file is gone. Ask for it again.");
                    saveAsDownload(name, new Blob([bytes]));
                  }).catch((caught: unknown) => setError(errorText(caught)));
                }}
              >
                <Download className="size-3.5 shrink-0" aria-hidden /> <span className="truncate">{name}</span>
              </button>
            </li>
          );
        })}
      </ul>
      {error ? <p role="alert" className="text-xs text-red-700 dark:text-red-400">{error}</p> : null}
    </div>
  );
}

/** A photo with its preview, or a file for the workspace (no `url`). */
type DraftFile = { file: File; url?: string };

function Composer({ running, onSend, onStop, models, model, onModel }: {
  running: boolean;
  /** False when the message was not sent: it stays here to try again. */
  onSend: (text: string, files: File[]) => Promise<boolean>;
  onStop: () => void;
  models: ModelChoice[];
  model: string;
  onModel: (id: string) => void;
}) {
  const [text, setText] = useState("");
  const [drafts, setDrafts] = useState<DraftFile[]>([]);
  const [problems, setProblems] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const empty = !text.trim() && drafts.length === 0;
  const photos = drafts.filter((draft): draft is Required<DraftFile> => draft.url !== undefined);
  const documents = drafts.filter((draft) => draft.url === undefined);

  function addFiles(files: File[]) {
    // An image is judged as a photo; anything else as a file for the workspace.
    const isImage = (file: File) => file.type.startsWith("image/");
    const refused = files.flatMap((file) => (isImage(file) ? photoProblem(file) : fileProblem(file)) ?? []);
    const newPhotos = files.filter((file) => isImage(file) && !photoProblem(file));
    const newDocuments = files.filter((file) => !isImage(file) && !fileProblem(file));
    const photoRoom = MAX_PHOTOS - photos.length;
    const fileRoom = MAX_FILES - documents.length;
    if (newPhotos.length > photoRoom) refused.push(`Up to ${MAX_PHOTOS} photos in one message.`);
    if (newDocuments.length > fileRoom) refused.push(`Up to ${MAX_FILES} files in one message.`);
    setDrafts([
      ...drafts,
      ...newPhotos.slice(0, photoRoom).map((file) => ({ file, url: URL.createObjectURL(file) })),
      ...newDocuments.slice(0, fileRoom).map((file) => ({ file })),
    ]);
    setProblems(refused);
  }
  function remove(draft: DraftFile) {
    if (draft.url) URL.revokeObjectURL(draft.url);
    setDrafts(drafts.filter((other) => other !== draft));
  }
  async function submit() {
    if (empty || running || sending) return;
    setProblems([]);
    setSending(true);
    const sent = await onSend(text.trim(), drafts.map((draft) => draft.file));
    setSending(false);
    if (!sent) return;
    for (const photo of photos) URL.revokeObjectURL(photo.url);
    setText("");
    setDrafts([]);
  }
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      className="m-2 flex flex-col gap-1 rounded-2xl border border-neutral-300 p-2 focus-within:border-neutral-900 dark:border-neutral-700 dark:focus-within:border-neutral-300"
    >
      {photos.length > 0 ? (
        <ul className="flex flex-wrap gap-2 p-1" aria-label="Attached photos">
          {photos.map((photo) => (
            <li key={photo.url} className="relative">
              <img src={photo.url} alt={photo.file.name} title={photo.file.name} className={`size-14 rounded-lg border border-neutral-200 object-cover dark:border-neutral-800 ${sending ? "opacity-50" : ""}`} />
              {sending ? null : (
                <button type="button" onClick={() => remove(photo)} aria-label={`Remove ${photo.file.name}`} title="Remove" className="absolute -end-1.5 -top-1.5 rounded-full bg-neutral-900 p-1 text-white dark:bg-white dark:text-neutral-900">
                  <X className="size-3" aria-hidden />
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {documents.length > 0 ? (
        <ul className="flex flex-wrap gap-1.5 p-1" aria-label="Attached files">
          {documents.map((draft, index) => (
            <li key={`${index}:${draft.file.name}`} className="flex max-w-full items-center gap-1.5 rounded-lg border border-neutral-200 px-2 py-1 text-xs dark:border-neutral-800">
              <FileText className="size-3.5 shrink-0" aria-hidden /> <span className="truncate">{draft.file.name}</span>
              {sending ? null : (
                <button type="button" onClick={() => remove(draft)} aria-label={`Remove ${draft.file.name}`} title="Remove">
                  <X className="size-3" aria-hidden />
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {sending && photos.length > 0 ? <p role="status" className="px-1 text-xs text-neutral-600 dark:text-neutral-400">Uploading photos…</p> : null}
      {problems.length > 0 ? (
        <div role="alert" className="px-1 text-xs text-red-700 dark:text-red-400">{problems.map((problem) => <p key={problem}>{problem}</p>)}</div>
      ) : null}
      <textarea
        value={text}
        readOnly={sending}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void submit();
          }
        }}
        rows={2}
        placeholder="Ask about orders, products, stock…"
        aria-label="Message"
        // Grows with the text from 2 to 12 lines, then scrolls.
        className="field-sizing-content max-h-[12lh] min-h-[2lh] resize-none bg-transparent px-1 outline-none"
      />
      <div className="flex items-center gap-2">
        <input
          ref={picker}
          type="file"
          accept={`${PHOTO_ACCEPT},${FILE_ACCEPT}`}
          multiple
          hidden
          aria-label="Photos and files"
          onChange={(event) => {
            addFiles([...event.target.files ?? []]);
            // The same file can be picked again after it was removed.
            event.target.value = "";
          }}
        />
        <button type="button" disabled={running || sending} onClick={() => picker.current?.click()} className={`${quiet} size-8 shrink-0 p-0!`} aria-label="Add photos or files" title="Add photos or files">
          <Paperclip className="size-4" aria-hidden />
        </button>
        <label className="min-w-0 flex-1">
          <span className="sr-only">Model</span>
          <select
            value={model}
            onChange={(event) => onModel(event.target.value)}
            className="max-w-full truncate rounded-md bg-transparent py-1 text-xs text-neutral-600 hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-800"
          >
            {models.map((choice) => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
          </select>
        </label>
        {running ? (
          <button type="button" onClick={onStop} className={`${primary} size-8 rounded-full p-0!`} aria-label="Stop">
            <Square className="size-3.5" aria-hidden />
          </button>
        ) : (
          <button type="submit" disabled={empty || sending} className={`${primary} size-8 rounded-full p-0!`} aria-label="Send">
            <ArrowUp className="size-4" aria-hidden />
          </button>
        )}
      </div>
    </form>
  );
}

import { Trash2, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { PastChat } from "../lib/workspace-store";

const action = "rounded-lg px-2 py-1 font-medium disabled:opacity-50";

/** The time for today, the day before that, the year too when it is another one. */
function when(at: number, now = new Date()): string {
  const date = new Date(at);
  if (date.toDateString() === now.toDateString()) return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return date.toLocaleDateString([], { day: "numeric", month: "short", ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
}

/** The store's past chats, over the open one: pick one to go on with it. */
export function History({ load, onOpen, onDelete, onClose }: {
  load: () => Promise<PastChat[]>;
  onOpen: (id: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onClose: () => void;
}) {
  const [chats, setChats] = useState<PastChat[] | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => setChats(await load()), [load]);
  const run = useCallback(async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => void run(reload), [run, reload]);

  return (
    <section
      aria-label="History"
      onKeyDown={(event) => { if (event.key === "Escape") onClose(); }}
      className="absolute inset-0 flex flex-col bg-white dark:bg-neutral-950"
    >
      <div className="flex items-center justify-between py-2 ps-4 pe-2">
        <h2 className="font-semibold">History</h2>
        <button type="button" autoFocus onClick={onClose} aria-label="Close history" title="Close history" className="rounded-lg p-2 text-neutral-600 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800">
          <X className="size-4" aria-hidden />
        </button>
      </div>
      {error ? <p role="alert" className="mx-4 mb-2 text-red-700 dark:text-red-400">{error}</p> : null}
      {chats?.length === 0 ? (
        <p className="px-4 text-neutral-600 dark:text-neutral-400">No past chats yet. When you start a new chat, the one before it is kept here.</p>
      ) : null}
      <ul className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {chats?.map((chat) => (
          <li key={chat.id} className="flex items-center gap-1 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800">
            {asking === chat.id ? (
              <>
                <p className="min-w-0 flex-1 truncate px-2 py-2">Delete this chat and its files?</p>
                <button
                  type="button"
                  autoFocus
                  disabled={busy}
                  onClick={() => void run(async () => {
                    await onDelete(chat.id).finally(() => setAsking(null));
                    await reload();
                  })}
                  className={`${action} text-red-700 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950`}
                >
                  Delete
                </button>
                <button type="button" onClick={() => setAsking(null)} className={`${action} me-1 hover:bg-neutral-200 dark:hover:bg-neutral-700`}>Keep</button>
              </>
            ) : (
              <>
                <button type="button" disabled={busy} onClick={() => void run(() => onOpen(chat.id))} className="flex min-w-0 flex-1 items-baseline gap-3 px-2 py-2 text-start">
                  <span dir="auto" className="min-w-0 flex-1 truncate">{chat.title}</span>
                  <time dateTime={new Date(chat.at).toISOString()} className="shrink-0 text-xs text-neutral-600 dark:text-neutral-400">{when(chat.at)}</time>
                </button>
                <button type="button" disabled={busy} onClick={() => setAsking(chat.id)} aria-label={`Delete ${chat.title}`} title="Delete" className="shrink-0 rounded-lg p-2 text-neutral-600 hover:bg-neutral-200 dark:text-neutral-400 dark:hover:bg-neutral-700">
                  <Trash2 className="size-4" aria-hidden />
                </button>
              </>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

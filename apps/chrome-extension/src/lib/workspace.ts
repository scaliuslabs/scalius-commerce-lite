// The panel's side of the chat's shell and files: the tools the model gets,
// the worker they run in, and the one way from there to the store, reads only.
import type { FromWorker, ToWorker } from "../workspace.worker";
import type { OpenAiTool, ToolLink, ToolOutcome } from "./agent";
import { COMMAND_TIMEOUT_MS, MAX_WORKSPACE_BYTES, WORK_DIR, type ShellAnswer, type ShellRequest } from "./shell-limits";
import type { StoreAnswer } from "./store-command";
import { listFiles, saveFiles, type FileInfo, type SavedFile } from "./workspace-store";

const text = (description: string) => ({ type: "string", description });

export const WORKSPACE_TOOLS: OpenAiTool[] = [
  {
    type: "function",
    function: {
      name: "bash",
      description: `Run a bash script in this chat's private workspace (${WORK_DIR}): pipes, loops, jq, awk, sed, grep, sort and the usual text tools, csv2json FILE, and 'store read' for store data. No network, Python, Node or SQL. Files stay for the whole chat; variables do not. Output over 16,000 characters is cut, so save large output to a file.`,
      parameters: { type: "object", required: ["command"], properties: { command: text("The script to run") } },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: `Create or replace a text file in the workspace. Files under ${WORK_DIR}/out are offered to the staff member as downloads.`,
      parameters: { type: "object", required: ["path", "content"], properties: { path: text(`Under ${WORK_DIR}, for example out/report.csv`), content: text("The whole file") } },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description: "Replace one exact piece of text in a workspace file. old_text must be in the file exactly once.",
      parameters: { type: "object", required: ["path", "old_text", "new_text"], properties: { path: text("The file"), old_text: text("The text to replace, copied exactly"), new_text: text("What to put in its place") } },
    },
  },
];

/** The tool call as the shell takes it; null when it is one of the store's own tools. */
export function shellRequest(name: string, args: Record<string, unknown>): ShellRequest | null {
  const tool = WORKSPACE_TOOLS.find((entry) => entry.function.name === name);
  if (!tool) return null;
  const wanted = tool.function.parameters.required as string[];
  for (const key of wanted) if (typeof args[key] !== "string") throw new Error(`${name} needs ${key} as text`);
  return { tool: name, ...Object.fromEntries(wanted.map((key) => [key, args[key]])) } as ShellRequest;
}

export type WorkspaceStore = {
  callTool: (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<ToolOutcome>;
  /** The bytes of a file link; it refuses a link that is not this store's own. */
  fetchFile: (link: ToolLink, signal: AbortSignal) => Promise<Uint8Array<ArrayBuffer>>;
  isFile: (link: ToolLink) => boolean;
};

/**
 * One read for the shell. Always scalius_read, whatever the worker sends. A
 * one-time secret and a browser step are kept for the staff member (`seen`);
 * the shell is told only that there was one.
 */
export async function readForShell(store: WorkspaceStore, args: Record<string, unknown>, signal: AbortSignal, seen: { links: ToolLink[]; secrets: string[] }): Promise<StoreAnswer> {
  const outcome = await store.callTool("scalius_read", args, signal);
  if (outcome.secret) seen.secrets.push(outcome.secret);
  const file = outcome.links?.find(store.isFile);
  if (file && !outcome.isError) return { kind: "file", name: file.name, bytes: await store.fetchFile(file, signal) };
  seen.links.push(...outcome.links ?? []);
  return { kind: "text", text: outcome.text, isError: outcome.isError };
}

export type Workspace = {
  run(request: ShellRequest, signal: AbortSignal): Promise<ToolOutcome>;
  close(): void;
};

/** What a command that was ended from outside is told: its own changes are gone, earlier ones are not. */
export const TIMED_OUT = "The command took too long and was ended. Files it changed were not saved; earlier files are kept.";

/** The shell of one chat for one turn: its worker starts with the first command, from the files as they are then. */
export function openWorkspace(chat: string, store: WorkspaceStore, startWorker = () => new Worker(new URL("../workspace.worker.ts", import.meta.url), { type: "module" })): Workspace {
  let worker: Worker | null = null;
  const end = () => {
    worker?.terminate();
    worker = null;
  };
  return {
    close: end,
    run(request, signal) {
      signal.throwIfAborted();
      if (!worker) {
        worker = startWorker();
        worker.postMessage({ type: "start", chat, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone } satisfies ToWorker);
      }
      const current = worker;
      const reads = new AbortController();
      const seen: { links: ToolLink[]; secrets: string[] } = { links: [], secrets: [] };
      return new Promise<ToolOutcome>((resolve, reject) => {
        const finish = (settle: () => void) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onStop);
          reads.abort();
          settle();
        };
        const answered = (answer: ShellAnswer) => finish(() => resolve({
          ...answer,
          ...(seen.links.length ? { links: seen.links } : {}),
          ...(seen.secrets.length ? { secret: seen.secrets.join("\n") } : {}),
        }));
        const onStop = () => {
          end();
          finish(() => reject(signal.reason));
        };
        // The shell ends a slow script itself; this ends one that no longer listens.
        const timer = setTimeout(() => {
          end();
          answered({ text: TIMED_OUT, isError: true });
        }, COMMAND_TIMEOUT_MS + 5_000);
        signal.addEventListener("abort", onStop, { once: true });
        current.onerror = (event) => {
          event.preventDefault();
          end();
          answered({ text: `The workspace stopped: ${event.message || "it could not start"}. Files saved before this command are kept.`, isError: true });
        };
        current.onmessage = ({ data }: MessageEvent<FromWorker>) => {
          if (data.type === "done") return answered(data.answer);
          void readForShell(store, data.args, reads.signal, seen).then(
            (answer) => current.postMessage({ type: "store-answer", id: data.id, answer } satisfies ToWorker),
            (error: unknown) => current.postMessage({ type: "store-answer", id: data.id, error: error instanceof Error ? error.message : String(error) } satisfies ToWorker),
          );
        };
        current.postMessage({ type: "run", request } satisfies ToWorker);
      });
    },
  };
}

// ─── Files staff attach ──────────────────────────────────────────────────────

const FILE_ENDINGS = [".csv", ".tsv", ".json", ".txt", ".md", ".html", ".xml"];
export const FILE_ACCEPT = FILE_ENDINGS.join(",");
export const MAX_FILES = 10;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const FILES_MARK = "\n\n[Attached files, in the workspace] ";

/** Why the chat does not take this file, or null when it does. */
export function fileProblem(file: { name: string; size: number }): string | null {
  const name = file.name.toLowerCase();
  if (/\.(xlsx?|ods|numbers)$/.test(name)) return `${file.name}: save the spreadsheet as CSV, then attach that.`;
  if (!FILE_ENDINGS.some((ending) => name.endsWith(ending))) return `${file.name}: attach a photo, or a CSV, JSON or text file.`;
  return file.size > MAX_FILE_BYTES ? `${file.name}: files can be up to 10 MB.` : null;
}

/** A free path under in/ for a file, its name kept readable and safe to type in a shell. */
export function attachedPath(filename: string, taken: ReadonlySet<string>): string {
  const safe = filename.normalize("NFC").replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "-").replace(/^[-.]+/, "") || "file.txt";
  const dot = safe.lastIndexOf(".");
  const [stem, ending] = dot > 0 ? [safe.slice(0, dot), safe.slice(dot)] : [safe, ""];
  for (let copy = 1; ; copy += 1) {
    const path = `${WORK_DIR}/in/${stem}${copy === 1 ? "" : `-${copy}`}${ending}`;
    if (!taken.has(path)) return path;
  }
}

/** Puts files into the chat's workspace; returns their paths. */
export async function attachFiles(chat: string, files: File[]): Promise<string[]> {
  if (files.length === 0) return [];
  const existing = await listFiles(chat);
  const taken = new Set(existing.map(({ path }) => path));
  const total = [...existing, ...files].reduce((sum, { size }) => sum + size, 0);
  if (total > MAX_WORKSPACE_BYTES) throw new Error("This chat's files would be over 50 MB. Start a new chat, or attach less.");
  const put: SavedFile[] = [];
  for (const file of files) {
    const path = attachedPath(file.name, taken);
    taken.add(path);
    put.push({ path, bytes: new Uint8Array(await file.arrayBuffer()) });
  }
  await saveFiles(chat, { put, remove: [] });
  return put.map(({ path }) => path);
}

/** The message as the model reads it and the chat saves it: the words, then where the files are. */
export function withFiles(content: string, paths: string[]): string {
  return paths.length === 0 ? content : `${content}${FILES_MARK}${JSON.stringify(paths)}`;
}

/** The words and the file paths of a message made by withFiles. */
export function splitFiles(content: string): { text: string; files: string[] } {
  const at = content.lastIndexOf(FILES_MARK);
  if (at === -1) return { text: content, files: [] };
  try {
    return { text: content.slice(0, at), files: JSON.parse(content.slice(at + FILES_MARK.length)) as string[] };
  } catch {
    return { text: content, files: [] };
  }
}

/** The files the chat made for the staff member: those under out/. */
export async function outputFiles(chat: string): Promise<FileInfo[]> {
  return (await listFiles(chat)).filter(({ path }) => path.startsWith(`${WORK_DIR}/out/`));
}

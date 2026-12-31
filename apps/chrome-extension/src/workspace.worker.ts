// The shell's own thread: a script that never ends freezes nothing, and Stop
// ends it. It holds no token: a store read is asked of the panel
// (lib/workspace.ts), which has one.
import { createShell, type Shell } from "./lib/shell";
import type { ShellAnswer, ShellRequest } from "./lib/shell-limits";
import type { StoreAnswer } from "./lib/store-command";
import { loadFiles, saveFiles } from "./lib/workspace-store";

export type ToWorker =
  | { type: "start"; chat: string; timeZone: string }
  | { type: "run"; request: ShellRequest }
  | { type: "store-answer"; id: number; answer?: StoreAnswer; error?: string };
export type FromWorker =
  | { type: "done"; answer: ShellAnswer }
  | { type: "store-read"; id: number; args: Record<string, unknown> };

const send = (message: FromWorker) => postMessage(message);
const waiting = new Map<number, { resolve: (answer: StoreAnswer) => void; reject: (error: Error) => void }>();
let reads = 0;
let chat = "";
let shell: Promise<Shell>;

function readStore(args: Record<string, unknown>): Promise<StoreAnswer> {
  const id = (reads += 1);
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    send({ type: "store-read", id, args });
  });
}

async function run(request: ShellRequest): Promise<ShellAnswer> {
  try {
    const ready = await shell;
    const answer = await ready.run(request);
    await saveFiles(chat, await ready.changes());
    return answer;
  } catch (error) {
    return { text: `The files could not be opened or saved: ${error instanceof Error ? error.message : String(error)}`, isError: true };
  }
}

onmessage = ({ data }: MessageEvent<ToWorker>) => {
  if (data.type === "start") {
    chat = data.chat;
    shell = loadFiles(chat).then((files) => createShell(files, readStore, { timeZone: data.timeZone }));
    shell.catch(() => undefined); // told to the first command
  } else if (data.type === "run") {
    void run(data.request).then((answer) => send({ type: "done", answer }));
  } else {
    const read = waiting.get(data.id);
    waiting.delete(data.id);
    if (data.answer) read?.resolve(data.answer);
    else read?.reject(new Error(data.error ?? "The store could not be read."));
  }
};

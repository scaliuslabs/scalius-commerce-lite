// The shell's two own commands. `store read` runs one scalius_read and leaves
// its rows in the shell, not in the chat: that is what makes thousands of rows
// affordable. It never leaves rows out in silence: a cut page is read again in
// smaller pages, and what cannot be read whole is an error. `csv2json` reads
// CSV with quoted commas and line breaks, which awk cannot.
import { defineCommand } from "just-bash/browser";
import { createCsvParser, type CsvDelimiter } from "@scalius/shared/store-transfer/csv";

/** What a store read answered, as the panel hands it to the shell: never a one-time secret. */
export type StoreAnswer =
  | { kind: "text"; text: string; isError: boolean }
  | { kind: "file"; name: string; bytes: Uint8Array<ArrayBuffer> };

/** One scalius_read; the panel fixes the tool, so the shell cannot reach a change. */
export type ReadStore = (args: Record<string, unknown>, signal?: AbortSignal) => Promise<StoreAnswer>;

/** Below the 60,000 characters a tool result is cut at (agent.ts), with room for its envelope. */
const PAGE_BYTES = 50_000;
const PAGE_ROWS = 100;
const MAX_PAGES = 2_000;
/** Kept beside the selected fields, so a numbered list still says whether it has more. */
const PAGING_POINTERS = ["/pagination", "/page", "/total", "/totalPages", "/totalIsCapped", "/hasMore"];

const STORE_USAGE = `Usage: store read <operationId> [options]     (reads only; changes go through scalius_write)
  --input JSON     the operation's input, e.g. '{"query":{"status":"active"}}'
  --select PTRS    JSON pointers to keep, comma separated, e.g. '/products/*/id,/products/*/name'
  --all            every page of a list, as one JSON array of rows
  --rows KEY       with --all, which list to take when the answer holds several
  --limit N        rows per page
  -o FILE          save to FILE (needed for file exports such as CSV)
Find operation ids with scalius_search and their inputs with scalius_describe.`;

class CommandError extends Error {}

type Options = { operationId: string; input: Record<string, unknown>; select: string[]; all: boolean; rows?: string; limit?: number; file?: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStoreArgs(args: string[]): Options {
  const [verb, ...rest] = args;
  if (verb !== "read") {
    throw new CommandError(verb && verb !== "--help" ? `store: only 'read' works in the shell; changes go through scalius_write\n${STORE_USAGE}` : STORE_USAGE);
  }
  const options: Options = { operationId: "", input: {}, select: [], all: false };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    const value = () => {
      const next = rest[(index += 1)];
      if (next === undefined) throw new CommandError(`store: ${arg} needs a value`);
      return next;
    };
    if (arg === "--all") options.all = true;
    else if (arg === "--input") {
      let input: unknown;
      try {
        input = JSON.parse(value());
      } catch (error) {
        if (error instanceof CommandError) throw error;
        throw new CommandError("store: --input is not valid JSON");
      }
      if (!isRecord(input)) throw new CommandError("store: --input must be a JSON object");
      options.input = input;
    } else if (arg === "--select") options.select.push(...value().split(",").map((pointer) => pointer.trim()).filter(Boolean));
    else if (arg === "--rows") options.rows = value().replace(/^\//, "");
    else if (arg === "--limit") {
      options.limit = Number(value());
      if (!Number.isInteger(options.limit) || options.limit < 1) throw new CommandError("store: --limit must be a whole number above 0");
    } else if (arg === "-o" || arg === "--output") options.file = value();
    else if (arg.startsWith("-")) throw new CommandError(`store: unknown option ${arg}\n${STORE_USAGE}`);
    else if (options.operationId) throw new CommandError(`store: unexpected '${arg}': one operation at a time`);
    else options.operationId = arg;
  }
  if (!options.operationId) throw new CommandError(STORE_USAGE);
  return options;
}

type Meta = { nextCursor?: string | null; truncated?: boolean; returned?: number; hint?: string; selectMissed?: Array<{ pointer: string; tryInstead?: string[] }> };
type Page = { data: unknown; meta: Meta };

class ReadRefused extends CommandError {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

async function readPage(read: ReadStore, args: Record<string, unknown>, signal?: AbortSignal): Promise<Page | Extract<StoreAnswer, { kind: "file" }>> {
  const answer = await read({ ...args, maxBytes: PAGE_BYTES }, signal);
  if (answer.kind === "file") return answer;
  let body: { ok?: boolean; data?: unknown; meta?: Meta; error?: { code?: string; message?: string } };
  try {
    body = JSON.parse(answer.text) as typeof body;
  } catch {
    throw new CommandError(`store: ${answer.text.slice(0, 500)}`);
  }
  if (answer.isError || body.ok === false) throw new ReadRefused(`store: ${JSON.stringify(body.error ?? body)}`, body.error?.code);
  return { data: unlabel(body.data), meta: body.meta ?? {} };
}

/** The one list of a page; `rows` names it when there are several. */
function rowsOf(data: unknown, rows: string | undefined): unknown[] {
  if (Array.isArray(data)) return data;
  const lists = isRecord(data) ? Object.entries(data).filter((entry): entry is [string, unknown[]] => Array.isArray(entry[1])) : [];
  const found = rows ? lists.find(([key]) => key === rows) : lists.length === 1 ? lists[0] : undefined;
  if (found) return found[1];
  throw new CommandError(lists.length === 0
    ? "store: the answer holds no list; read it without --all"
    : `store: name the list to take with --rows: ${lists.map(([key]) => key).join(", ")}`);
}

/**
 * Buyer-written values without the store's {untrusted: ...} label: in a file it
 * would turn a name into "[object Object]" in a CSV. The label is not lost to
 * the model: all of the shell's output is marked as data (shell.ts).
 */
function unlabel(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unlabel);
  if (!isRecord(value)) return value;
  const entries = Object.entries(value);
  if (entries.length === 1 && entries[0]![0] === "untrusted") return unlabel(entries[0]![1]);
  return Object.fromEntries(entries.map(([key, entry]) => [key, unlabel(entry)]));
}

type Next = { cursor: string } | { page: number } | null;

/** Where a list goes on. The store's lists say it in different ways; one that says it is paged but not how is an error. */
function nextPage(data: unknown, meta: Meta, rows: number, soFar: number, asked: number): Next {
  const paging = isRecord(data) ? (isRecord(data.pagination) ? data.pagination : data) : {};
  const cursor = meta.nextCursor ?? paging.nextCursor;
  if (typeof cursor === "string" && cursor) return { cursor };
  if (cursor === null) return null;
  const current = typeof paging.page === "number" ? paging.page : asked;
  const next = { page: current + 1 };
  const flag = paging.hasMore ?? paging.hasNextPage;
  if (typeof flag === "boolean") return flag ? next : null;
  if (typeof paging.totalPages === "number") {
    return current < paging.totalPages || (paging.totalIsCapped === true && rows > 0) ? next : null;
  }
  if (typeof paging.total === "number") return soFar < paging.total && rows > 0 ? next : null;
  if (typeof paging.page === "number") throw new CommandError("store: this list does not say whether it has more pages; read its pages one by one");
  return null;
}

async function readAll(read: ReadStore, options: Options, signal?: AbortSignal) {
  const query = isRecord(options.input.query) ? options.input.query : {};
  const firstPage = typeof query.page === "number" ? query.page : 1;
  let limit: number | undefined = options.limit ?? PAGE_ROWS;
  let all: unknown[] = [];
  let at: Next = null;
  let missed: Meta["selectMissed"];
  const seen = new Set<string>();
  for (let pages = 0; pages < MAX_PAGES; pages += 1) {
    signal?.throwIfAborted();
    const input: Record<string, unknown> = at && "page" in at ? { ...options.input, query: { ...query, page: at.page } } : options.input;
    let page: Awaited<ReturnType<typeof readPage>>;
    try {
      page = await readPage(read, {
        operationId: options.operationId,
        input,
        ...(options.select.length ? { select: [...options.select, ...PAGING_POINTERS] } : {}),
        ...(limit === undefined ? {} : { limit }),
        ...(at && "cursor" in at ? { cursor: at.cursor } : {}),
      }, signal);
    } catch (error) {
      if (error instanceof ReadRefused && error.code === "limit_not_supported" && limit !== undefined && options.limit === undefined) {
        limit = undefined;
        continue;
      }
      throw error;
    }
    if ("kind" in page) throw new CommandError("store: this operation answers with a file: leave out --all and add -o FILE");
    const { data, meta } = page;
    missed ??= meta.selectMissed;
    if (meta.truncated) {
      // The cursor of a cut page is past the rows that were cut, so the page is read again, smaller.
      const fits = meta.returned ?? 0;
      if (fits < 1 || limit === undefined || fits >= limit) {
        throw new CommandError("store: a page is too large to read whole: keep only the fields you need with --select");
      }
      limit = fits;
      if (at && "page" in at) {
        // Pages of another size start elsewhere: begin again.
        at = null;
        all = [];
      }
      continue;
    }
    const wrong = missedNote(missed, options.select);
    // Nothing selected leaves no list at all: say which pointers were wrong, not that there is no list.
    if (wrong && data === null) throw new CommandError(wrong.trim());
    const rows = rowsOf(data, options.rows);
    for (const row of rows) all.push(row);
    const next = nextPage(data, meta, rows.length, all.length, at && "page" in at ? at.page : firstPage);
    if (!next) return { rows: all, missed };
    if ("cursor" in next) {
      if (seen.has(next.cursor)) throw new CommandError("store: the list repeats a page; nothing was saved");
      seen.add(next.cursor);
    }
    at = next;
  }
  throw new CommandError(`store: more than ${MAX_PAGES} pages; narrow the read with --input`);
}

function missedNote(missed: Meta["selectMissed"], own: string[]): string {
  const wrong = (missed ?? []).filter(({ pointer }) => own.includes(pointer));
  return wrong.length === 0
    ? ""
    : `store: --select matched nothing for ${wrong.map(({ pointer, tryInstead }) => `${pointer}${tryInstead?.length ? ` (try ${tryInstead.join(" or ")})` : ""}`).join(", ")}\n`;
}

const failed = (error: unknown) => ({ stdout: "", stderr: `${error instanceof Error ? error.message : String(error)}\n`, exitCode: 1 });

export function storeCommand(read: ReadStore) {
  return defineCommand("store", async (args, ctx) => {
    try {
      const options = parseStoreArgs(args);
      const save = async (content: string | Uint8Array, what: string, stderr: string) => {
        await ctx.fs.writeFile(ctx.fs.resolvePath(ctx.cwd, options.file!), content);
        return { stdout: `Saved ${what} to ${options.file}\n`, stderr, exitCode: 0 };
      };
      if (options.all) {
        const { rows, missed } = await readAll(read, options, ctx.signal);
        const json = `${JSON.stringify(rows)}\n`;
        const note = missedNote(missed, options.select);
        return options.file ? await save(json, `${rows.length} rows`, note) : { stdout: json, stderr: note, exitCode: 0 };
      }
      const page = await readPage(read, {
        operationId: options.operationId,
        input: options.input,
        ...(options.select.length ? { select: options.select } : {}),
        ...(options.limit === undefined ? {} : { limit: options.limit }),
      }, ctx.signal);
      if ("kind" in page) {
        if (!options.file) throw new CommandError(`store: this answers with a file (${page.name}): add -o FILE`);
        return await save(page.bytes, `${page.name}, ${page.bytes.byteLength} bytes,`, "");
      }
      if (page.meta.truncated) throw new CommandError("store: the answer is too large to read whole: use --all for a list, or --select for the fields you need");
      const json = `${JSON.stringify(page.data)}\n`;
      const more = page.meta.nextCursor ? "store: this is the first page only; add --all for every row\n" : "";
      const note = missedNote(page.meta.selectMissed, options.select) + more;
      return options.file ? await save(json, `${json.length} characters`, note) : { stdout: json, stderr: note, exitCode: 0 };
    } catch (error) {
      if (ctx.signal?.aborted) throw error;
      return failed(error);
    }
  });
}

/** CSV with a header row to a JSON array of objects, every value text. */
function csvToJson(text: string, delimiter?: CsvDelimiter): string {
  let header: string[] | undefined;
  const rows: Array<Record<string, string>> = [];
  const parser = createCsvParser(({ fields }) => {
    if (!header) {
      const names = new Map<string, number>();
      header = fields.map((field, index) => {
        const name = field.trim() || `column_${index + 1}`;
        const count = (names.get(name) ?? 0) + 1;
        names.set(name, count);
        return count === 1 ? name : `${name}_${count}`;
      });
      return;
    }
    // Object.fromEntries, not assignment: a column called __proto__ stays a column.
    rows.push(Object.fromEntries(fields.map((field, index) => [header![index] ?? `column_${index + 1}`, field])));
  }, delimiter ? { delimiter } : {});
  parser.push(text);
  parser.end();
  return JSON.stringify(rows);
}

export const csv2jsonCommand = defineCommand("csv2json", async (args, ctx) => {
  const [file, ...others] = args;
  if (!file || others.length > 0 || file.startsWith("--")) {
    return failed("Usage: csv2json FILE     (a CSV with a header row, as a JSON array of objects; - reads standard input)");
  }
  try {
    const bytes = file === "-"
      ? Uint8Array.from(ctx.stdin as unknown as string, (byte) => byte.charCodeAt(0)) // a pipe carries bytes, one per character
      : await ctx.fs.readFileBuffer(ctx.fs.resolvePath(ctx.cwd, file));
    return { stdout: `${csvToJson(new TextDecoder().decode(bytes))}\n`, stderr: "", exitCode: 0 };
  } catch (error) {
    return failed(`csv2json: ${error instanceof Error ? error.message : String(error)}`);
  }
});

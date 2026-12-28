// Settings the store's host fixes: `SCALIUS_SETTINGS` on the API Worker, a JSON object of settings documents and the
// fields it fixes in them, such as {"platform":{"apiUrl":"https://api.example.com"}}. They win over the saved row in
// every read, so a wrong web address typed in the dashboard cannot cut the store off, and a save that would change one
// is refused. They are never written into the row: taken away, the saved values stand again.
import { AsyncLocalStorage } from "node:async_hooks";

type Fields = Readonly<Record<string, unknown>>;
export type FixedSettings = Readonly<Record<string, Fields>>;

const storage = new AsyncLocalStorage<FixedSettings>();

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The binding's value (its text, or the object a wrapper passes); null when it is not an object of objects. */
export function parseFixedSettings(value: unknown): FixedSettings | null {
  if (value === undefined || value === null || value === "") return {};
  let read: unknown = value;
  if (typeof value === "string") {
    try {
      read = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return isRecord(read) && Object.values(read).every(isRecord) ? read as FixedSettings : null;
}

/** Runs one request or job of the store with what its `env` fixes. A value that cannot be read fixes nothing; `/readyz` says so. */
export function runWithFixedSettings<T>(value: unknown, work: () => T): T {
  return storage.run(parseFixedSettings(value) ?? {}, work);
}

/** What the host fixed in a document; undefined when nothing. */
export function fixedSettingsOf(document: string): Fields | undefined {
  const fixed = storage.getStore();
  return fixed && Object.hasOwn(fixed, document) ? fixed[document] : undefined;
}

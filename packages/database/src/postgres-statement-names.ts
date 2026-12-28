/**
 * Names for the statements the store sends again and again.
 *
 * PostgreSQL plans a statement each time it comes without a name, and planning an order's statements takes several
 * times as long as running them. One that comes with a name is parsed once a connection, and planned a few times at
 * most, for as long as the connection lasts: at a pooler (Hyperdrive, PgBouncer) that is longer than the Worker's own.
 */
import { sha256HexSync } from "@scalius/shared/hash";

/** A text is worth a kept plan once this copy of the Worker has sent it so often: a store with little to do keeps none. */
const WORTH_A_NAME = 10;
/** The most texts one copy names. The server keeps the plan of each on every connection, about 0.2 MB. */
const MOST_NAMES = 500;

export interface StatementNames {
  /** The name of a text that is sent again and again; undefined for any other. */
  of(text: string): string | undefined;
  /** These are sent without a name from now on. */
  drop(texts: Iterable<string>): void;
  /** So is every text: something on the way keeps no names. */
  stop(): void;
}

/**
 * A name is the digest of its text, so every copy of the Worker calls one text the same, and two texts never share
 * one. It says nothing of the values, or of whose they are.
 */
export function createStatementNames({ after = WORTH_A_NAME, most = MOST_NAMES } = {}): StatementNames {
  const names = new Map<string, string | null>();
  const sent = new Map<string, number>();
  let stopped = false;
  return {
    of(text) {
      const known = names.get(text);
      if (known !== undefined || stopped || names.size >= most) return known ?? undefined;
      const times = (sent.get(text) ?? 0) + 1;
      if (times <= after) {
        if (sent.size >= 2 * most) sent.clear();
        sent.set(text, times);
        return undefined;
      }
      sent.delete(text);
      const name = `s_${sha256HexSync(text).slice(0, 40)}`;
      names.set(text, name);
      return name;
    },
    drop(texts) {
      for (const text of texts) names.set(text, null);
    },
    stop() {
      stopped = true;
      names.clear();
      sent.clear();
    },
  };
}

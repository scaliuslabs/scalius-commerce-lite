/**
 * Names for the statements the store sends again and again.
 *
 * PostgreSQL plans a statement each time it comes without a name, and planning an order's statements takes several
 * times as long as running them. One that comes with a name is parsed once a connection, and planned a few times at
 * most, for as long as the connection lasts: at a pooler (Hyperdrive, PgBouncer) that is longer than the Worker's own.
 */
import { sha256HexSync } from "@scalius/shared/hash";

/** The most texts one copy of the Worker names. The server keeps a plan of each on every connection. */
const MOST_NAMES = 1_000;

export interface StatementNames {
  /** The name of a text that was asked for before: most texts of a store that comes once are not worth a kept plan. */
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
export function createStatementNames(most = MOST_NAMES): StatementNames {
  const names = new Map<string, string | null>();
  const once = new Set<string>();
  let stopped = false;
  return {
    of(text) {
      if (stopped) return undefined;
      const known = names.get(text);
      if (known !== undefined) return known ?? undefined;
      if (names.size >= most) return undefined;
      if (!once.delete(text)) {
        if (once.size >= most) once.clear();
        once.add(text);
        return undefined;
      }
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
      once.clear();
    },
  };
}

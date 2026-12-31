// Which layout a thing uses, as the one rule over ids: the shop, the API and
// the previews ask it with the theme document (`resolveStorefrontLayout`,
// layouts.ts), the dashboard's forms with the list of layouts they already
// read. Kept free of the theme's schema, so a form does not load it.

/** What an id means: another id it stands for, the theme's default, "follow" (as if nothing had been named), or null: no such layout. */
export type StorefrontLayoutMeaning = { id: string } | "default" | "follow" | null;

export interface StorefrontLayoutDecision {
  /** Null: the theme's default. */
  id: string | null;
  /** Who chose it: the thing itself, a category above it, or nobody. */
  from: "own" | "category" | "default";
  /** The choice's place in `named`; null when none of them counted. */
  at: number | null;
  /** Ids named on the way that there is no layout for: they were passed over. */
  unknown: string[];
}

/**
 * `named` is every choice made for the thing, the most specific first: its
 * own, then (a product's) each category's above it, the nearest first. One
 * nobody can draw is passed over; with none left, the theme's default.
 */
export function chooseStorefrontLayout({ named, means }: {
  named: ReadonlyArray<string | null | undefined>;
  means: (id: string) => StorefrontLayoutMeaning;
}): StorefrontLayoutDecision {
  const unknown: string[] = [];
  for (const [at, id] of named.entries()) {
    if (!id) continue;
    const meaning = means(id);
    if (meaning === "follow") continue;
    if (meaning === null) {
      unknown.push(id);
      continue;
    }
    return { id: meaning === "default" ? null : meaning.id, from: at === 0 ? "own" : "category", at, unknown };
  }
  return { id: null, from: "default", at: null, unknown };
}

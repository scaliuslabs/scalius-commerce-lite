// How a setting's label is found among a catalog's keys, apart from the catalog.

/** Where a form's labels come from, most specific first; the shared `f` scope is always last. */
export type LabelScope = readonly string[];

export const sectionLabelScope = (type: string): LabelScope => [`s.${type}`];
export const blockLabelScope = (slot: string, variant: string): LabelScope => [`b.${slot}.${variant}`, `b.${slot}`];

/** The most specific of `keys` for a setting path (`slides.alt`), plus an optional suffix (`help`, a choice value). */
export function labelKeyIn(keys: ReadonlySet<string>, scope: LabelScope, path: string, suffix?: string): string | null {
  const tail = suffix === undefined ? "" : `.${suffix}`;
  const segments = path.split(".");
  // The shared scope matches the path, then ever shorter ends of it
  // (`tabs.source.kind` reads `f.source.kind`, then `f.kind`).
  const shared = segments.map((_, index) => `f.${segments.slice(index).join(".")}${tail}`);
  const candidates = [...scope.map((prefix) => `${prefix}.${path}${tail}`), ...shared];
  return candidates.find((key) => keys.has(key)) ?? null;
}

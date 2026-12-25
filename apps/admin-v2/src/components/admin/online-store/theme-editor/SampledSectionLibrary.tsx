import type { ComponentProps } from "react";
import { SectionLibrary } from "./SectionLibrary";
import { useSectionSamples } from "./use-section-samples";

/** The library with the store's own records in its previews, the ones a section it adds starts with. */
export function SampledSectionLibrary({ language, ...library }: Omit<ComponentProps<typeof SectionLibrary>, "samples"> & {
  /** The store's language; null until its languages are read. */
  language: string | null;
}) {
  return <SectionLibrary {...library} samples={useSectionSamples(language, library.open).samples} />;
}

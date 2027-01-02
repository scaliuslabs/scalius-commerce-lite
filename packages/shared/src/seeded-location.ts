/** The location every store starts with, as its migration names it, until the merchant renames it: in the reader's language on every page, file and paper. */
export const SEEDED_LOCATION_NAMES = { en: "Main location", bn: "প্রধান লোকেশন" } as const;

/** A location's name as its reader sees it. */
export const locationNameIn = (name: string, language: string | null | undefined): string =>
  name === SEEDED_LOCATION_NAMES.en && language === "bn" ? SEEDED_LOCATION_NAMES.bn : name;

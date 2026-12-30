// Apart from the search (./place-search): a page that shows a chosen place needs its name, not the matcher.

/**
 * A place name as a buyer reads it: a courier's lower-case word starts with
 * a capital ("Double mooring" reads "Double Mooring"); other letters stay.
 */
export function placeDisplayName(name: string): string {
  return name.replace(/(^|[\s\-(/])([a-z])/g, (_, before: string, letter: string) => before + letter.toUpperCase());
}

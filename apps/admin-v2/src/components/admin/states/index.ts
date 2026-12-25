/**
 * The dashboard's one family of state views (polish bar E1–E3, L1–L3,
 * R1–R6). Every screen draws empty, failed, missing, forbidden, offline,
 * read-only and loading states from here; see "States" in DESIGN.md.
 */
export { EmptyState, FilteredEmptyState } from "./EmptyState";
export { ErrorState } from "./ErrorState";

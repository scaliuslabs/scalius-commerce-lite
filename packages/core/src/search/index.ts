// Text search on every provider: D1's FTS5 tables, or the search index of
// Turso and PostgreSQL, with the same matches and ranks. Domain search lives
// with its domain (catalogue search and the site search in modules/catalog).
export {
  isFts5SearchEnabled,
  searchBestFirst,
  sanitizeFtsQuery,
  sanitizeSearchTokens,
  searchKeyColumn,
  searchKeys,
  searchMatch,
  searchMatcher,
  searchRank,
  type SearchSource,
} from "./text-search";
export { peopleSearch, type PeopleSearch, type PeopleSource } from "./people-search";
export { isNamedResource, refreshBrandSearchWords, removedNamesStatements, searchTextSuffix, searchTextWithNames, translatedNamesStatement, translationSearchName } from "./translated-names";
export { backfillSearchText, searchTextBackfillDueProbes } from "./search-text-backfill";
export { indexWritesDay, readIndexWriteBudget, SEARCH_TEXT_FILLED_ROW_WRITES, type IndexWriteBudget } from "./index-write-budget";
export { fts5ReindexDueProbes, readFts5OldThrough, reindexFts5Slice, type Fts5ReindexResult } from "./fts5-reindex";

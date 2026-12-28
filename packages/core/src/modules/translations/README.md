# Translations

The store's languages and the translation of its buyer text ([MARKETS-DESIGN.md](../../../../../docs/MARKETS-DESIGN.md), D9). Read this before a buyer-facing read shows text a merchant writes.

## The rules

- `store_languages` is the one list of the store's languages. The default language is the backup market's root presence locale. Only a published language's presences are served.
- `resolveTranslatedRecord()` and `translationChain()` in `@scalius/shared/translations` are the one fallback: the page's locale in its market, the page's locale, the default locale in the market, the default locale, then the source value. An empty field falls through.
- **Saves.** The editor sends the `sourceDigest` and opaque `revision` from its read for each resource. A changed source, translation or handle refuses the whole batch (409), product parts included. Without them (an API client that leaves them out) the last write wins. A save answers `committedRevision` for each written resource, captured in the write, because a later read may already hold another edit. Text typed during a save keeps its original source and that revision.
- A saved translation records each field's source digest: a later source edit marks it Outdated, and its text stays served. A machine result is discarded when its source or revision changed, or its draft was saved, discarded or deleted.
- Apps sync through the stable `translations.*` operations, under the same revision guard, deletes included.
- A root read folds no translation and keeps its bytes. A presence read folds its translations into a statement it already runs (`translationColumns`, `productTranslationRowsSql`), or, for rows from code or another read (delivery rates, payment methods), reads them in one statement (`readTranslationChains`).
- Theme text and app component settings are translated on presence reads (`storefrontThemeTextOf`, `translateStorefrontTheme`). A theme preview keeps its draft's own words.
- A handle lookup tries the source handle, then a localized one (the page's language first, else any): a buyer who switches language on a localized URL still reaches the page.
- Search finds products, categories and pages by their names in every language (`packages/core/src/search/translated-names.ts`).
- Customer emails and SMS have a version per language, and a send uses the buyer's.

## Cache dependencies

`tr:<type>:<id>` per resource (a product's options and values advance `tr:product:<id>`), `tr:slugs:<type>` and `tr:slugs:<type>:<locale>` for a handle space, `tr:locales` for the presences' locales, the default language and the published languages. A read of more than 128 resources declares the coarse `t:translations` and `t:localized_slugs`.

## Not translated

Attribute names and values, the SEO document, the invoice footer and agent product sections serve the source text, and a listing sorted by name orders by the source name. The platform has no machine translation provider; an app provides one through the `translation` port.

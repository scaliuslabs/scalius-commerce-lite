---
name: scalius-marketing
description: Set up Scalius store tracking and marketing feeds. Use to connect Meta Pixel and the Conversions API (with a test event code), Google Analytics 4 or Tag Manager, TikTok Pixel and Cloudflare Web Analytics, check that events arrive, handle tracking consent, and review product feed health for Google and Meta.
license: AGPL-3.0-only
---

# Scalius Marketing

Follow the loop in `scalius`. Recipes: [references/recipes.md](references/recipes.md). Reviewed workflows: [references/workflows.md](references/workflows.md).

## Tracking scripts

- Each provider is one analytics entry (`dashboard.analytics.create`): created inactive, then switched on with `dashboard.analytics.set_active`. Ask for the real ID (Pixel ID, `G-` measurement ID, TikTok code); never enter a placeholder.
- Cloudflare Web Analytics takes the real token or the official beacon snippet; the store rewrites it into its own beacon.
- `dashboard.analytics.health` reports the scripts' readiness without calling the providers.

## Server events

- Meta: `dashboard.meta_conversions.update` stores the Pixel ID, access token and an optional test event code.
- GA4 (`G-` ID and API secret) and TikTok (pixel code and access token): `dashboard.tracking.update`, each section at the revision `dashboard.tracking.get` returned.
- Tokens and API secrets are secrets: the merchant pastes them, and you never repeat them.
- Prove it with `dashboard.analytics.send_test_event`, or after a storefront visit with `dashboard.analytics.tracking_health` (all three, last 24 hours) and `dashboard.meta_conversions.logs_list` (Meta). Meta and TikTok show test events in their Events Manager while a test event code is set: remove it when the merchant is done testing.
- Browser and server events share one event id, so each is counted once.

## Consent

The store has its own consent banner. Markets that sell to the EEA, the UK or Switzerland always ask before anything runs. For the others the merchant chooses `consent.otherRegions` in `dashboard.tracking.update`: `notice` (default), `opt_in` or `link_only`. Never write consent code into a tracking snippet.

## Feeds

- `dashboard.seo.feed_diagnostics` explains why products are left out (no image, no positive price, sold out, excluded). `dashboard.seo.feed_row_preview` shows one product's exact rows.
- Feed facts come from the catalog; fix them there (`scalius-catalog`). Never invent brands, conditions or categories to fill a feed.

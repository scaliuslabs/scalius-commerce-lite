# Warranty

Warranty policies with immutable revisions, warranty records per fulfilment line, and claims backed by conversation threads.

## Tables

| Table | Role and constraints |
|-------|----------------------|
| `warranty_policies` | The editable policy. `provider` is `brand` or `store`. Duration is 1 to 120 `days`, `months` or `years`, or `lifetime = 1` (the duration columns then hold 120 years, pinned by a CHECK). Replacement is 0 to 90 days or NULL. Terms are at most 4,000 characters. `current_revision_id` is the revision checkout freezes. `archived_at` hides it. `version` is the CAS token. `app_id` and `app_key` mark an app's coverage plan, never listed, edited or given to a product. |
| `warranty_policy_revisions` | Immutable buyer-facing copy of a policy. Triggers refuse update and delete. |
| `order_item_warranties` | One record per fulfilment line (id `wty_<fulfilment line id>`): `starts_at`, `expires_at`, `replacement_until`, `voided_at`. |
| `warranty_claims` | `status` is `open`, `in_progress`, `resolved` or `rejected`; `resolved` needs a `resolution` (`repair`, `replacement`, `refund`, `other`). At most one claim in `open` or `in_progress` per warranty. |

| Column | Role |
|--------|------|
| `products.warranty_policy_id` | The product's policy, or NULL. `SET NULL` on delete. |
| `product_variants.warranty_mode` | `inherit` (default: the product's policy), `policy` (the SKU's own) or `none`. |
| `product_variants.warranty_policy_id` | The SKU's own policy, set exactly in `policy` mode. `RESTRICT` on delete. |
| `order_items.warranty_revision_id` | The revision frozen at commit, immutable by trigger. |

The SKU fields are not part of the app API, webhooks or events.

## Policies on products and SKUs

- A policy edit that changes a buyer-facing field inserts the next revision and points the policy at it in one batch, guarded by the `version` the editor loaded. Revisions are never deleted.
- A SKU's effective warranty is its own live policy (`policy`), nothing (`none`), or its product's live policy (`inherit`). An archived own policy gives nothing: it never falls back to the product's.
- A product may point only at a live policy, and a SKU may be given only a live one. A SKU keeps a policy archived after it was chosen, so saving the matrix again never fails on it. A copied product keeps live policies; a SKU whose own policy is archived is copied as `none`.
- Only an option SKU has a warranty of its own; a product's one SKU only inherits. A gift card has no warranty: the save that makes a product one clears the product's policy and puts every SKU on `inherit`.
- `planMatrixSkuWarranties` is the matrix save's one authority. A new option row takes its source row's warranty. A row that restores a combination in the editor starts at `inherit` unless it names its warranty; `variants.restore` and `variants.create` of the app API bring the SKU back with its own (`restoredRowsKeepWarranty`). An unknown policy is refused.
- The product page carries `product.warranties` (each effective live policy once) and each variant's `warrantyId` (null: none). The buy box shows the chosen SKU's; with no exact SKU, the one every matching SKU shares, else none.

## Records

- Checkout freezes the effective policy's current revision onto the order line inside the commit batch, so an edit never changes what a buyer bought. Staff orders, lines an edit adds and an expanded bundle's component lines (each its own SKU) take the same path; a line an edit keeps keeps its revision, and so does more of it.
- A trigger on `order_fulfillment_lines` creates one record per fulfilment line with a frozen revision. It starts at the fulfilment's creation time; a lifetime one never expires. A voided fulfilment voids it. The receipt that brings back the last unit handed over of a line voids the line's store records (`endReturnedWarranties`); a line returned in part keeps them.
- An app covers units of a line with `issueAppWarranties` and ends them with `voidAppWarranties`, both by target (the line holds `quantity` of the app's records, voided ones counted; at least `quantity` are void), so a repeat changes nothing. Its records are claimed and shown like any other; `warranty.issued` and `warranty.voided` come from the table's triggers.

## Claims

- Buyers claim only an active warranty: not voided, not expired, checked again inside the batch. A buyer is the account that owns the order or a guest holding the receipt proof. Staff may open a goodwill claim on an expired warranty, never on a voided one.
- Opening a claim is one batch: the thread, the claim, its event line, the description as the first public message with at most 3 photos, and the notification. The claim id derives from the warranty and a client key from the form (`claimIdFor`), so a double submit lands on the same claim.
- Claims never change money, stock, fulfilment or order status. A replacement goes through a manual order or return, a refund through the refund dialog; staff start both from the order.
- Staff move a claim with the `version` they loaded, and a status change writes a public line in the thread. Reopening needs the warranty's open-claim slot to be free.

## Cache dependencies

`warranty_policies` is registered: an edit advances `p:<id>` of every product that points at it or has a SKU that names it. A SKU's two warranty columns are buyer-visible and advance its product. The other tables are private, or frozen at checkout and read by no public route.

/**
 * The recorded budgets of the capacity harness (capacity-budget.test.ts),
 * per capacity and operation: the most D1 calls, D1 statements and
 * external subrequests each may use (after-response work included). They are the measured
 * values of the seeded store, so a new query or a new sequential await fails
 * the test before it reaches production. Raising one is a decision: say why
 * in the commit message.
 *
 * The default theme is Market (Dec 30, 2026): its homepage has a row of brands (31 -> 32 statements, 52 -> 58 rows) and
 * its product page the comparison and the key facts (36 -> 38, 51 -> 60 rows), each in the batch the page reads anyway, so no round trip more.
 *
 * Regenerate after a deliberate change with `pnpm capacity:budget --record`,
 * which prints this file's `BUDGETS` source.
 *
 * Ended answers of a search app go with the other expired rows (2026-12-30): one indexed delete more in the batch that
 * already runs, no call, row or scan: cron-idle 19 -> 20 / 77 -> 78 statements, standard drain-idle-pages 93 -> 94.
 *
 * Carts nobody ordered are bounded (2026-12-28): once an hour the abandoned checkout sweep weighs them in two
 * statements of the batch that marks who left, so no call more: standard cron-idle 75 -> 77 statements,
 * drain-idle-pages 91 -> 93, and in both one full scan more (15 -> 16).
 *
 * A save ranks its own product alone, and only when it moved what ranks it; the bulk edit's products are listed and
 * ranked before it, as a shop's are (2026-12-25): admin-bulk-edit-20 at standard 158 -> 96 statements.
 * A search ranks its best matches in one read of the index (2026-12-25): page-search-miss 634 -> 326 rows, 16 -> 11 scans.
 *
 * Refunds measured again (2026-12-25): each case makes one call and one statement less than recorded.
 *
 * An order asks first whether a product's listing row can have changed (2026-12-25): this meter's estimate counts
 * the question (a 3-line order: 45 -> 53 rows, 12 -> 20 scans) and not the SKUs it no longer reads. D1's own count
 * falls: 713 -> 610 for 3 simple products, 35,901 -> 1,204 for 10 products of 150 SKUs (checkout-rows-read.test.ts).
 * A batch that holds the cache clock writes each key once: bulk-run-chunk 1,084 -> 460 rows written, a bulk edit of
 * 20 products 974 -> 708 (small capacity) for the two statements that hold and free the clock.
 *
 * Every value measured again (2026-12-25): the budgets above what their case takes now came down to it. Raised:
 * small capacity cron-idle 14 -> 15 statements, the nightly delete of finished app jobs (one indexed read, and no
 * call more: the two purges of app deliveries go in one).
 *
 * Small capacity order-refund-subscribers-1 50 -> 52 rows read, the top of the range its drain order gives.
 * Then 52 -> 53, and -3 72 -> 73 (2026-12-26): no read is new. The two runs of one case take 50 and 53: the drain now meets
 * two deliveries that carry the order (4 rows each) where it met the refund's (1 row) as one of them.
 *
 * Discount code uses (2026-12-25): the nightly check compares each code's count with its uses, one scan of each
 * table in a statement it already ran: cron-nightly 35 -> 37 full scans, no call, statement or row more in this store.
 *
 * A market's new currency (2026-12-25): as many list prices as one save writes (3,333 / 10,000), two rows each here:
 * the price and its product's checkout fence. D1 bills five or six, a price's three indexes and a first fence with it
 * (market-currency-writes.test.ts).
 *
 * Old exchange rates (2026-12-25): Home's setup guide asks its one statement for markets whose app went quiet,
 * a row for each market of the store: admin-setup-guide 2,124 -> 2,125 rows read, 8 -> 9 scans.
 *
 * The nightly pass is remembered (2026-12-25): the hour's first tick reads one row, whether the day's pass is
 * done (cron-idle and the standard drain-idle-pages +1 call and row, one tick in 60). The pass counts its try,
 * hands its minute's sweeps to the next tick and marks the day done: cron-nightly 20 -> 25 / 26 -> 31 calls.
 *
 * What came back is owed (2026-12-25): a refund first reads whether its order's returned goods are still owed
 * and the money set aside that is no part of the sale (a tip kept, cash above the balance), then writes the
 * return's debt mark in its settlement batch: every refund case +1 call, and one table scan less.
 *
 * A payment of an order already placed tells its buyer (2026-12-25): the batch that lands it writes that message,
 * which is sent after the response: its content batch, the shop's sender setting, a receipt claimed and closed, and
 * the message's own end. payment-webhook-confirmed 24 -> 28 calls, 41 -> 51 statements, 12 -> 17 rows written.
 *
 * A shop's language without saved checkout text (2026-12-25): the page's words read answers with the shop's
 * language where it found nothing: 1 row more on the home, product and category page misses.
 *
 * Guest orders at sign-in (2026-12-25): the session's batch asks whether any guest order joins the account, and
 * the link's statements run only then: customer-otp-verify 21 -> 12 statements, the same 8 calls. A sign-in
 * that joins orders makes one more call.
 *
 * Recommendations in sets (2026-12-25): one refresh reads popularity once and its candidates' facts in
 * one set, and scores them in JavaScript, instead of one round of statements per two ranked products. Standard capacity:
 * nightly pass 120 -> 29 calls and 766 -> 344 statements, product save 26 -> 15 / 120 -> 68, bulk edit
 * 53 -> 16 / 326 -> 156. Small capacity rows read of the product save (178 -> 266) and the nightly pass
 * (20,323 -> 20,422) rose in this estimate only, which counts the facts now returned to JavaScript and
 * not index rows: D1's own rows_read of a product save fell (catalogue-rows-read.test.ts).
 * notification-order-created and order-cancel-stock-subscribers-*: -1 call, -3 statements, -1 row written.
 * The commit before this change measures the same, so the record was stale, not the code cheaper.
 *
 * Expired agent storefront contexts (2026-12-14): the context sweep also ends an expired buyer agent's
 * context (its buyer's phone cleared), one more indexed read of the (status, expires_at) range per tick,
 * no rows on an idle store: the paid cron and drain ticks +1 call and +1 statement (62 -> 63 / 72 -> 73
 * cron-idle, 76 -> 77 / 88 -> 89 drain-idle-pages).
 *
 * Browser checkout on the storefront context (2026-12-13): a buyer's cart check, quote and order are the
 * context's steps, so each measured browser checkout carries the context's own work: a new browser's one
 * insert (1 call, 1 row written), a quote's cart sync (2 calls: the context read and the update, 1 row
 * written when the cart changed), and one context read in every step (1 call, 1 row read). The order's
 * commit batch adds the context's fence and the cart's clearing (2 statements, 1 row written). So a quote
 * is +4 calls (10 -> 14), a cart check +2, a commit +1 call and +3 statements; the paid cron and drain
 * pass +2 calls for the expired-browser-context sweep. The commit-with-subscribers rows move the same.
 * Small capacity order-refund-subscribers-1 is back at 56 rows read, the top of the 54 to 56 range its drain order
 * gives (2026-11-23 note below): the context's ids shift which delivery's payload the drain reads first.
 *
 * Buyer receipt and account order reads (2026-11-22, not in this harness: measured on the
 * migrated SQLite schema by storefront-orders/buyer-order-view.d1.test.ts, which holds the
 * poll and the method count fixed). Deciding the payment the buyer may make plans every
 * enabled online method against one set of the order's reads, so the page read does not grow
 * with the methods. Three methods, an incomplete checkout whose payment failed: receipt 24
 * calls / 26 statements (mono-repo 16 / 18), account order 19 / 26 (mono-repo 15 / 22, which
 * checked fewer refusals); a paid order: receipt 17 / 19 and account 11 / 18 (mono-repo 17 / 19
 * and 12 / 19). The status poll omits the decision: 18 statements, as before. A built-in
 * gateway reads its own settings row when it is planned (the test gateways read none).
 *
 * The receipt and account order reads are bounded by BUYER_ORDER_READ_BUDGETS below.
 *
 * Bulk editor (2026-11-13, F5): a save of 20 products' price and counted stock
 * is one request on both capacities: every row commits in one batch, one statement
 * per kind of change (19 calls at small capacity with the route and the recommendation
 * refresh after mono-repo's recommendation split, whose batched refresh adds the
 * same 20 statements to every product save; before, 10 requests of about 12 calls each).
 *
 * Recommendation batches (2026-11-13): a batch ranks two products, not 25,
 * so it stays under about 200 ms of SQL time (D1 runs a batch serially and a
 * storefront cache miss waits behind it); its popularity is read once per
 * batch and stored lists are written 100 products a batch. Calls return to
 * about mono-repo's (Free product save 18, nightly 25, bulk edit 19; Paid 25
 * -> 24, 125 -> 119, 56 -> 53); statements rise by one popularity read per
 * two ranked products (small capacity 56 -> 59, 55 -> 58, 61 -> 64; standard capacity 105 -> 111,
 * 713 -> 763, 306 -> 326).
 *
 * Rows written is the cost: D1 bills $1 a million (reads are $0.001), so a store's price is the rows
 * its operations write. `rowsWritten`/`rowsRead`/`fullScans` bound the worst run, exactly (the
 * counters never move between runs: see below); `mean*` bounds a steady state. docs/SCALE.md
 * explains the billed multiplier.
 *
 * Deterministic cases (2026-11-23): every budget is the measured value, with no headroom, because
 * a case's counters are now a function of the case alone. The gate had failed at random: a write
 * landing in a new second fires the `updated_at` triggers (admin-bulk-edit-20 measured 1,058 rows
 * when a second ended between its runs, 978 when none did, budget 1,028), random ids decided which due
 * deliveries a drain took first, Web Crypto's thread pool decided how concurrent delivery lanes
 * interleaved (order-refund-subscribers-3 moved by a statement), and each case measured what the
 * cases before it left (due deliveries, warm caches, a never-built catalogue projection). Now every
 * test starts from one checkpoint of a store in steady state (catalogue projections built for this
 * version, today's recommendation lap done, a 99-line order taken, the dashboard opened once), the
 * clock moves one second before each measured run and never otherwise, and randomness and Web
 * Crypto are deterministic. Re-measured on that store, budgets rose only where the old order had
 * measured less than a running store does: the storefront page misses (they ran before the seeded
 * catalogue's projections existed, so the category and search lists were empty: category 5 -> 6
 * calls, rows read 9 -> 51), the product save at standard capacity (its refresh now finds stored lists naming the
 * product: 24 -> 26 calls), the nightly pass (a day that sold the whole catalogue: 119 -> 120 calls
 * at standard capacity), drain-busy (+1 call: the order's due notices) and bulk-edit rows read (stored lists).
 * Most others fell: leftovers no longer land in a later case (a 3-line order with no subscriber
 * 18 -> 14 calls; a refund of a gift-card purchase 27 -> 23), and a subscriber case's setup has
 * its events dispatched and its messages sent before the measured write (a refund with 3 webhooks
 * at standard capacity drained them: 116 -> 89 calls).
 *
 * Measured cases draw from a fixed point of the seeded sequence (2026-11-23,
 * `checkpointState`), never from wherever the setup left it: a new permission's seed rows
 * (each draws an id before the checkpoint) had shifted every later id, and at small capacity a bounded
 * webhook drain takes due deliveries by id, so another event's payload was built in the measured
 * run. Re-recorded on the fixed point, four small capacity cases moved by one or two statements and their
 * rows: order-refund-subscribers-1 (64 -> 65 statements, 56 -> 54 rows read) and -3 (62),
 * order-full-refund-cancel-subscribers-1 (81) and -3 (78, 108 rows read). Traced per run, the
 * statement counts differ by 1 to 2 with which delivery's payload the drain reads first (the
 * order's: orders, order_items; or the refund's: order_refunds, order_refund_lines,
 * refund_attempts), and the rows read by 1 to 3 with it; at three other fixed points the same
 * cases land within those ranges. order-3-line-commit-subscribers-8 reads 98 or 101 rows by the
 * run (both within one case); its worst run is 101. Standard capacity is unchanged.
 * 2027-01-02: an order's lines draw their ids otherwise (their place in the cart first), which shifts every later id
 * once more: order-3-line-commit-subscribers-8 now builds the customer's payload first (25 calls, 77 statements, as
 * with three subscribers), order-full-refund-cancel-subscribers-3 reads 104 rows.
 *
 * What rules start from (2026-12-26): the three subscribers of order-3-line-commit hear every topic, so an
 * order notes each of its three SKUs once (`sellable_changes`, +3 rows written). A store where nobody listens
 * writes what it wrote: order-3-line-commit-subscribers-0 is unchanged. An order that finds the note writes it again,
 * so that the database sees it meet the drain: +3 rows written by a 3-line cancel or refund with subscribers. The
 * trigger on a counted unit looks through the channels (+3 scans of 4 rows, admin-bulk-edit-20): the meter counts a
 * WHEN as if it always ran whole, this one stops at once where nobody listens.
 *
 * Set-based checkout writes (2026-12-14): a commit's reservation is three statements over one JSON row set
 * of its claims (the movement insert, the counter update, the final guard), and its lines and their tax
 * snapshots one statement each over one JSON row set of its lines, instead of one statement a SKU and
 * chunks of 5 and 16 lines. Statements no longer grow with the lines (write-scaling.test.ts holds it):
 * checkout-20-commit 126 -> 62, checkout-99-commit 385 -> 63 (the buyer-state refresh's second group of
 * 90 SKUs), a 3-line commit 71 -> 62; full scans 133 -> 15 on 99 lines. Calls and rows written are
 * mono-repo's (the recorded 15 calls had been one above its measurement since the browser-context change).
 *
 * Home's setup guide (2026-12-13): a new case, `admin-setup-guide` (16 calls, 20 statements). Its facts
 * statement reads what it counts (sample records, drafts, digital SKUs), never the catalogue
 * (setup-guide-rows-read.test.ts measures that with D1's own rows read).
 *
 * New orders by email (2026-12-27): Home's setup guide reads who gets them beside its other settings documents, and
 * says when email cannot send them: admin-setup-guide 2,125 -> 2,126 rows read, the same calls and statements.
 *
 * The taxes screen on the app operations (2026-12-25): opening it reads one statement less (no screen used the delivery
 * places) and a country's page reads nothing of its own. A country's save reads its answer in the write's round trip:
 * 5 -> 4 calls, 6 -> 8 statements. One product's group: the same 5 calls, 14 -> 16 statements. The product list counts
 * no total any more (a count of every product, which this meter does not see) and reads its page's rows by id: 27 -> 52.
 * Purchasing on the app operations (2026-12-25): a purchase order or a transfer opens in one read, header, lines and
 * history together (3 -> 2 calls), so each save, which answers the document, costs one call less too. Receiving 20 lines
 * looks at every SKU's low-stock level in one read instead of two calls a line: 49 -> 12 calls, 97 -> 64 statements
 * (a transfer sent: 51 -> 14). Two of those calls keep the first answer under the request's key, as for every app
 * operation, and one reads the answer: the document, which its page read again before (3 calls more).
 * A shop without Firebase (2026-12-25) is not asked about it: the document comes with the settings an order's
 * message and a checkout read anyway, so every order, its message and its cancel take 1 call and 1 statement less.
 *
 * Unset admin push (2026-12-13): a store with no Firebase account stops its FCM push after one
 * settings read, so the after-response work interleaves differently and the small capacity refund drain
 * builds the order's payload instead of the refund's second one: order-refund-subscribers-1
 * 54 -> 55 rows read, 65 -> 64 statements, the same 36 calls (the ordering noise above; standard capacity
 * 82 -> 81 rows read).
 *
 * Browser checkout on the storefront context with unset admin push (2026-12-13): together they
 * move the small capacity full-refund drain's ordering by one read, order-full-refund-cancel-subscribers-1
 * 82 -> 83 rows read, the same calls and statements (each change alone stayed within 82).
 * A refund names its amount (2026-12-25), which is checked against the order's price step first: one more call and
 * statement in the full refund cases, as the part refunds always had.
 * The sales facts keep the money given back beside the rest (0239): one more row written per refund.
 *
 * Recovery contacts (2026-11-23): a new buyer's email code also asks, in the round trip that
 * already asks whether the email is a closed account's, whether a sign-in reset named it
 * (`customer-otp-verify` 19 -> 20 statements, the same 8 calls).
 *
 * Account summary (2026-11-23): a signed-in buyer's numbers read one row per currency
 * (`account_order_totals`) and their threads, so 300 orders cost what one does: 12 calls, 13
 * statements, 10 rows read on both capacities (`account-summary`, `account-summary-300`). A signed-in
 * buyer's order writes fire the account totals triggers, which the guest cases never do:
 * `checkout-3-commit-signed-in` (the insert refreshes one totals row) and `order-refund-signed-in`
 * (the refund's paid amount refreshes it again). `order-refund-signed-in-300` is that refund for an
 * account with 300 more orders in the currency: the same calls, statements and rows written. The
 * refresh inside the trigger reads one index entry and one row per order the account has in the
 * currency; this meter counts the rows statements return, not a trigger's reads, so it shows none.
 *
 * order-lifecycle (2026-10-14, queue retirement): one 3-line order costs 34 D1
 * calls, the commit and its after-response work together; with the queue it
 * was 40 (13 for the commit, the rest in the queue consumer).
 *
 * Refund announcement (2026-11-03): the settlement batch also carries its
 * guard, the announced marker, the timeline line and the notice's outbox row
 * (the route no longer writes them in calls of their own). The recorded
 * 53 statements / 6 full scans were already stale: the base measured 48 calls,
 * 56 statements and 7 full scans (the 7th, the notice delivery's read of the
 * settings table's revision, predates this change). Now 43 calls, 56
 * statements, 7 full scans: the attempts turn refunded inside the settlement
 * batch. A refund of a gift-card purchase (`order-refund-gift-card`, a ৳1,000
 * card partly refunded in cash) measures 29 calls, 51 statements, 2 full scans:
 * the claim's clawback and the settlement ride batches that run anyway.
 * Status/refund (2026-10-15): 32/41 calls with RBAC warm, 38/47 in isolation
 * with a cold marker. Both retain a 50-call cap; other counters cover both runs.
 * Earlier 71/80 counts included the next run's setup.
 * The first admin list now measures existing RBAC reconciliation against seeded
 * roles, matching real first-admin setup: 9 calls, 15 statements, 0 writes. Its
 * 1,255 estimated reads include permission/grant scans; warm lists read 53 rows.
 * Cron (2026-10-15): first bundled-app registration creates three Object types;
 * their capacity checks add three scans of the at-most-100-row type catalogue.
 * INSERT RETURNING avoids rereading each created type. Measured worst calls are
 * 23 small capacity / 62 standard capacity; steady-state writes remain zero on both profiles.
 * Delivery concurrency (2026-11-13): a pass with more deliveries than its four
 * slots first reads each delivery's endpoint (one batch: the webhook rows' subscription
 * and the app rows' app, by id) so one slow endpoint holds one slot. Standard capacity only (small capacity
 * passes never exceed four): +2 statements and a row read per delivery; sending
 * at once also makes the rows a claim reads (an app's deliveries in flight) vary by a few.
 * Bulk runs (2026-10-19): every tick's drain looks for a due bulk run (one
 * indexed read of bulk_runs, no rows on an idle store): +1 call per tick,
 * 24 small capacity / 63 standard capacity idle.
 * Server tracking (2026-10-19): the GA4/TikTok due rows and the hourly purges
 * ride in the Meta outbox's batch (no new call): +3 statements on the standard capacity
 * idle tick that runs it, 69 with bulk runs; small capacity is unchanged.
 * Trigger scans (2026-10-20): the meter now also plans the triggers a write
 * fires (capacity-meter.ts). Every scan it found in a trigger body reads a
 * small configuration table, never one that grows with the catalogue or the
 * orders: navigation_menus (products/categories/collections/pages navigation
 * dependency triggers) and sales_channels (channel stock and publishing
 * triggers). A product save fires both: fullScans 27 -> 29 small capacity, 55 -> 57
 * Standard capacity; the drain's rebuild chunk fires one: 10 -> 11 small capacity. Recorded as an
 * accepted cost, not a code change.
 * New cases (2026-10-20): a bulk run's 90-product chunk in coarse cache-clock
 * mode (7 calls, 1,944 rows: about 22 rows a product, so a 5,000-item run is
 * about 108k rows, still above small capacity's 100k daily writes); a 3-line checkout
 * with Meta, GA4 and TikTok on (45 calls of small capacity's 50); a hosted payment
 * confirmation with the three purchases (25 calls).
 * Due-work probe (2026-10-21): one statement asks every background drain's
 * index probes whether it has due rows (scheduled/due-work.ts) and only those
 * drains run. Idle tick mean 8.78 -> 2.78 calls small capacity, 9.73 -> 3.73 standard capacity; worst
 * idle minute 15 -> 10 small capacity, 51 -> 45 standard capacity; a busy drain tick 12 -> 7 small capacity,
 * 13 -> 8 standard capacity. The probe's one-row SELECT adds one row read a tick.
 *
 * FTS5 update guards (2026-10-21, migration 0169): a SKU's stock write no longer
 * deletes and re-inserts its unchanged search text, nor a product's revision
 * bump: rows written per 20-line checkout commit 559 -> 365, 99-line
 * 2,523 -> 1,503, 3-line order 93 -> 69, SKU stock change 48 -> 6, bulk run
 * chunk 1,944 -> 996. Budgets lowered to the new measurements.
 *
 * SKU stock change (2026-10-21): the stable write answering its SKU (L1) had
 * taken it to 13 calls and 18 statements (the Idempotency-Key lease adds no
 * call: its claim and completion are the two the key always cost). The
 * operation's reads (its key's earlier result, the SKU, the location with the
 * SKU's on-hand there) are one batch, and the SKU's read-back rides at the end
 * of the commit batch: 9 calls, 17 statements. Run alone, the case pays 6 more
 * for the cold RBAC reconciliation marker (15).
 *
 * Status commands in one batch (2026-11-03): a status change sends its CAS,
 * stock, timeline line and customer message as one batch (one more statement:
 * the guard proving the change landed) and no longer re-reads the order or
 * re-writes its inventory action: order-status-change 50 -> 36 calls, 42 -> 43
 * statements, 35 -> 17 rows written; order-refund 50 -> 42 calls. New case
 * bulk-confirm: one request of the store's slice (30 orders at small capacity, 90 on
 * Standard capacity) is one read and one batch per 30 orders, its messages handed to the
 * store's bounded sender: 14 calls at small capacity, 187 at standard capacity (20 deliveries).
 *
 * Bulk confirm with a stock repair (2026-11-04): 29 new orders and one
 * restored order, whose stock is reserved again through the full status
 * change after the cheap batches: 26 calls at small capacity (of 50), 197 at standard capacity.
 * Standard capacity bulk-confirm rowsRead 255 -> 256 (one row of run-to-run noise).
 *
 * Refund attempt claims (2026-11-13): a refund's provider acceptance names the
 * attempt's claim in the refund row's own update (an EXISTS on the attempt),
 * so a request whose lease ran out writes nothing: +1 row read per provider
 * allocation, no call, no statement (order-refund-gift-card 51 -> 53,
 * order-refund-subscribers-1 98 -> 100, -3 166 -> 168 rows read at small capacity).
 *
 * Payment session state (2026-11-13): the batch that lands a payment also
 * moves the session it names to `paid`: +1 statement, no call
 * (payment-webhook-confirmed 39 -> 40 statements).
 *
 * Payments landing together (2026-12-25): that batch starts with a guard proving
 * the order is the one the payment was read against, so a second payment
 * landing at the same moment writes nothing and is recorded late: +1 statement,
 * no call (payment-webhook-confirmed 40 -> 41 statements).
 *
 * One payment ends the order's other pages (2026-12-28): the batch that lands a
 * payment closes every other page of its order, which could still be paid:
 * +1 statement, no call (payment-webhook-confirmed 52 -> 53 statements).
 *
 * Payment webhook (2026-10-24): +2 statements, no call. The event claim
 * checks the event's legacy key in its own insert batch (exact event ids,
 * one round trip), and the batch that lands a payment closes the
 * off-session commands it settles (39 statements, 25 calls).
 *
 * Order notification (2026-11-03): one order_created message (buyer email,
 * staff push without Firebase, one staff email) was 37 D1 calls: the settings
 * documents read 9 times, the order and its context 6, provider health twice
 * per channel, 3 calls per receipt and the staff alert recorded twice. A
 * dispatch now reads its context and documents in one batch on a scoped
 * handle, each receipt claim or skip is one statement and the staff alert is
 * one batch recorded once: 12 calls.
 *
 * Event drain (2026-11-03): a drain claimed and fanned out each event on its
 * own (a claim, a subscriber read, an insert and a re-read per target, a
 * mark: about 8 calls an event), so small capacity took 2 events a tick. One statement
 * now claims the drain, each target reads its subscribers once and writes
 * every delivery in one round trip, and one batch marks the drain: 6 calls
 * whatever the count. Small capacity now drains 20 events and sends 4 deliveries a
 * tick (2 after a write, in the write's invocation): 24 calls with 5 apps
 * and 3 webhooks (160 delivery rows).
 *
 * Measured CPU (2026-12-25): an event costs 0.04 ms, not the 0.2 assumed, so
 * small capacity drains 50 events, in the same calls: 237 -> 567 rows written,
 * 356 -> 866 read, as many an event. A confirmed order costs 0.3 ms, not 0.1:
 * bulk-confirm takes 20 orders a request there instead of 30.
 *
 * Recommendation ranking split (2026-11-13): SQLite 3.54.1 refused the
 * one-statement ranking (a CTE expanded after 100 cursors), so each ranking is
 * four one-row reads and a scoring statement, and the refresh sends every
 * product's reads in one batch and every scoring in another (25 products a
 * batch). D1 calls drop: product save 21 -> 18 small capacity, 35 -> 25 standard capacity; the
 * nightly pass 28 -> 25 small capacity, 216 -> 125 standard capacity. Statements rise by 4 per
 * refreshed product (36 -> 56 small capacity, 57 -> 105 standard capacity; nightly 35 -> 55,
 * 317 -> 713), which no cap counts: D1's 50 (small capacity) and 1,000 (standard capacity) queries
 * per invocation count a batch() as one query, and per-statement limits hold
 * for each statement. The returned-rows meter rises by the four aggregate rows
 * per product (164 -> 175 small capacity, 348 -> 378 standard capacity, before headroom); D1's own
 * rows read (capacity-rows-read.ts on the seeded store) move 15,041 -> 15,044
 * for one product and 194,487 -> 194,547 for twelve (+0.03%). The nightly
 * pass's rows read and full scans drop with it.
 * Pinned clock (2026-11-03): the analytics seal took the wall clock, so each
 * real day the file ran later sealed one more day on the first idle tick
 * (cron-idle had reached 123 rows written against 117). The seal and the
 * nightly pass now take the tick's scheduled time, and the harness starts the
 * wall clock and SQL time at 2026-10-03T10:00Z, so a run on any day measures
 * the same store. Re-measured: idle worst minute 19 -> 10 calls small capacity (the
 * seeded orders are 12 days old, not 40: nothing ages into a sweep), 57 -> 48
 * Standard capacity.
 *
 * Measured, not capped (2026-11-03): status change and refund held the small capacity
 * cap (50) as their budget. Each is now its worst measured run, which is the
 * case run alone with a cold RBAC marker: status 40 calls / 44 statements,
 * refund 48 / 56 (warm, in the full file: 34 and 42). The retention job's
 * Meta log and order-history purges add 5 calls to the standard capacity sweep tick
 * (cron-idle 48 -> 53); the small capacity worst minute stays 10.
 *
 * Private pages (2026-11-23): the first run of a new version reads the
 * published theme once to compile its private pages with that version's
 * checker (a write only when an older checker compiled them), independent of
 * the projection rebuild: it reads the version, claims it pending, and marks it
 * settled after the compile, once per version. A settled version costs no call
 * but one row: the sweep reads the version's key where it used to claim it
 * (cron-idle rows read 7,037 -> 7,038 standard capacity; mean rows read 1.57 -> 1.6 small capacity,
 * 2.14 -> 2.2 standard capacity; calls and statements unchanged).
 *
 * Webhook subscribers (2026-11-03): a 3-line order's commit and after-response
 * work with 0, 3 and 8 store webhooks subscribed to every topic. Small capacity sends at
 * most 2 deliveries after the response (the cron sends the rest), each six
 * sequential calls: 30 calls, then 54 to 56 at 3 and 8 (which two deliveries
 * go first varies by a call or two), over small capacity's 50 from three subscribers on
 * (a known gap the file asserts with `it.fails`). Standard capacity sends up to 25: 30, 81
 * and 146.
 *
 * Status change and refund with 1 and 3 webhooks (2026-11-04, after the
 * bulk-confirm status rework): Small capacity 48 and 54 calls for a status change (cold
 * RBAC marker at one subscriber: inside 50 at one, over it at three), 66 for a
 * refund at both, over the 50 (the same known gap). standard capacity's refund cases drain
 * up to 25 due deliveries the earlier cases left (249 and 293 calls). One
 * uploaded app subscribed to every order event: 48 calls at small capacity, inside 50.
 * Which deliveries the after-response drain takes first depends on random
 * ids, so the subscriber cases move by a call or two between runs: their
 * budgets carry 2 calls and 4 statements of headroom over the worst run seen.
 *
 * State-machine fixes (2026-11-19). A product save carries one more statement
 * in its write batch, the guard that no active product ends priced at zero
 * (59 -> 60 small capacity, 111 -> 112 standard capacity; no extra call). The agent housekeeping job
 * gained three steps (an uncollected pairing or OAuth request loses its
 * connection when it expires; ended requests and pairings are deleted): they
 * ask "anything due?" in one statement, so the small capacity worst idle minute is 11
 * calls and 21 statements, not the 14 and 24 of a query per step. standard capacity's
 * sweep tick, which runs every job, also carries the upload sweep's check for
 * abandoned Files uploads and stalled deletes: 60 -> 63 calls, 70 -> 73.
 *
 * Merged tree (2026-11-04, after the event-drain and notification rework):
 * every subscriber case fits small capacity's 50, so the known gap is closed. Small capacity,
 * worst run: an order 16 calls with no webhook, 27 with 3 or 8, 24 with one
 * app; a status change 33 and 30 with 1 and 3 webhooks; a refund 44 and 42.
 * The subscriber cases now leave no app, webhook or due delivery behind
 * (`withoutSubscribers`), so the drain case and they measure only their own.
 * Re-recorded once on this tree: most writes fell with the batched drain
 * (3-line order 34 -> 14 calls, status change 36 -> 24, refund 48 -> 36);
 * bulk confirm and its repair now batch more statements into fewer calls
 * (small capacity 14 -> 9 calls, 104 -> 105 statements; standard capacity 455 -> 475 statements);
 * the standard capacity sweep tick measures 2 calls more (56), not traced to one change.
 *
 * Staff and buyer limits (2026-11-04, after the auth hardening merged): a
 * staff password sign-in reserves its per-email and per-network attempts in
 * D1 before the check and gives a right answer's attempt back (6 -> 9 calls);
 * an OTP request counts the store-wide ceiling atomically after its cooldown
 * (13 -> 16 calls). The standard capacity sweep tick also sweeps lapsed attempt windows in
 * the OTP rate-limit cleanup job (56 -> 58 calls).
 *
 * Stock in one read (2026-11-04, final audit F1): a cancel that releases a
 * 3-line order's stock, or a full refund that cancels it, needed 52 to 56 D1
 * calls at small capacity with any webhook subscriber, its after-response work
 * included: preparing the stock read the order, its lines, then each SKU's
 * counters, movement generation and ledger context one at a time (12 calls
 * for 3 lines), and the low-stock check after it 2 calls a SKU. The order,
 * lines, SKUs, movements and an open return are now one read batch, and the
 * alerts one read (plus one write batch only when an alert changes). New
 * cases, small capacity worst run: cancel with stock 28 / 39 / 37 calls at 0 / 1 / 3
 * webhooks, full refund that cancels 30 / 41 / 39 (before: 48 / 54 / 52 and
 * 42 / 56 / 54); budgets carry the subscriber cases' 2 calls and 4 statements
 * of headroom. Lowered with it: status change 24 -> 18 calls, and its rows
 * read 1,339 -> 34 (the per-SKU generation count walked the movement type
 * index), refund rows read 1,341 -> 27, the subscriber status changes and
 * refunds 2 to 7 calls each. Raised: bulk-confirm-repair +2 statements
 * (its restored order's read batch has 5 statements where 3 calls read the
 * order, its line and its generation), and the status change with 3
 * webhooks reads 5 rows more (the order's movements and SKUs come whole).
 * Merged fix wave (2026-11-13): several branches re-recorded budgets on their
 * own bases; on the merged code three record runs measure less than several
 * of them hold, so every budget looser than the worst of the three runs is
 * lowered to it (the docs/SCALE.md table is regenerated from this file). The
 * subscriber and webhook cases keep their 2 calls and 4 statements of headroom
 * (concurrent deliveries vary by up to 2 calls between runs).
 *
 * Merged rc.1 wave (2026-11-27): the buyer-page sheet check after a deploy was a sweep of its own: every
 * Standard capacity sweep tick read its settled mark (+1 call, +3 on the first) and the longer small capacity rotation moved which
 * job each minute runs (cron-idle mean rows read 1.6 -> 1.7 small capacity, 2.2 -> 2.34 standard capacity; drain-busy 8 -> 11
 * calls small capacity). It is now a stage of the post-deploy settle (`requestPostDeployProjectionRebuild`), so a
 * settled version costs the one read it always did and every idle and drain case is back to v2.0.0-beta.8.
 * The idle payment pages end in the batch that reads the due cancel commands, not a call of their own:
 * drain-idle-pages 11 -> 10 calls small capacity, 75 -> 74 standard capacity (the same statements).
 *
 * The hold sweep left the rotation (2026-12-25): a round takes 22 minutes at small capacity, not 23, and each minute has
 * another job. The drain cases now name the sweep they run beside, so a change of the rotation's length no longer moves them.
 * The recommendation rotation reads its queue by a key range, not by a scan of `system_kv` (cron-idle mean rows read
 * 1.6 -> 1.37 small, 2.2 -> 1.67 standard capacity).
 *
 * The database's size (2026-12-25): on D1 the retention job's first run of a day asks the size (`SELECT 1`) in place
 * of deleting, and the statement's one answer row counts as read: rows read 7,030 -> 7,031 cron-idle and 7,630 -> 7,631
 * drain-idle-pages, standard capacity. Calls and statements stay: the size is saved with the job's position, and each
 * run makes one of two passes of five statements (pruneOrderHistory).
 *
 * The delivery fee left the card query (2026-12-25): home, category and search read it once for all their cards, one row
 * more, and the card query is five cursors shorter.
 *
 * Sales that wait for a repaired tracker are looked for once an idle hour (2026-12-25): one row more in the idle and idle
 * payment page ticks. The nightly pass reads the receipts and courier updates it purges in passes of their own (+99 rows,
 * one scan), and a bulk run's chunk one row more for what its approval holds.
 *
 * A refund marks the order's refunds beside its returns when money may still be owed back (2026-12-25): one statement and
 * one row more in the write it already makes.
 *
 * Disputes (2026-11-13): a refund reads the order's disputes beside its payment
 * ledger, in the batch that reads the ledger (no new call): the request's read
 * and the settlement's read, +2 statements; a refund of a gift-card purchase
 * also reads them in its clawback settlement, +3. Every payment insert stays
 * free of a scan: the disputes' payment key is indexed.
 *
 * Emails in the shop's colour (2026-12-25): the statement that reads the live theme's logo also returns its button
 * colour, so it answers a row for a store without a logo too. This estimate counts returned rows: a run that sends one
 * message reads 1 more (small capacity bulk-confirm 48 -> 49 and bulk-confirm-repair 62 -> 63, order-refund-gift-card
 * 39 -> 40 at both); the theme row itself was read before. A run's later messages share the first one's store
 * (`withRunStoreIdentity`), so standard capacity bulk-confirm fell (475 -> 418 statements,
 * 302 -> 265 rows) with bulk-confirm-repair (315 -> 258, 196 -> 159), and an app is told the store without that statement.
 *
 * A buyer's message reads the providers' blocks in its order's batch and is judged there (2026-12-25): every operation
 * that sends one makes 1 call less (small capacity notification-order-created 10 -> 9). A message no channel can take
 * reads them too, so bulk-confirm, bulk-confirm-repair and order-refund-gift-card make 1 statement more a message, no call.
 *
 * Six clean-ups became one job of one call (2026-12-25, core utils/expired-rows.ts). Its 16 statements are small capacity's
 * most in a tick (15 -> 18), where the six made 13 calls; standard capacity's sweep tick makes 12 calls less (cron-idle
 * 63 -> 51, drain-idle-pages 77 -> 65) with 3 statements more. A round takes 17 minutes at small capacity, not 22, so an
 * idle minute reads 1.64 rows, not 1.39.
 *
 * A product's search words name its option, attribute and brand values (2026-12-27): every facet refresh writes them
 * with one statement more, in the same call (admin-product-save, admin-tax-product, bulk edit and run 1 more; the busy
 * drain's rebuild 1 more at small capacity, 2 at standard).
 *
 * A receipt's unit costs (2026-12-28): worked out in the batch once the units are in, and then written to the SKUs, one
 * row more a line: admin-purchase-order-receive 104 -> 124 rows written and 152 -> 180 read for 20 lines, 2 -> 4 scans of
 * the few sales channels (the triggers of a SKU's update). What a receipt or a transfer answers is read from its saved
 * movements in the same batch, a row a line: admin-transfer-* +20 rows read, a receipt one call less. No sale or transfer of the same
 * moment stands between the units an average counts and the cost it gives them.
 *
 * The tax settings, and a product put in a class, ask in their own write that the class they name is still there
 * (2026-12-28): a statement and a row more, no call.
 *
 * An email offers paying online only when a method can take the money (2026-12-30): in a store with an online method
 * chosen that is the order, its payment plan and its session count, one call each, and the link (one more reads the
 * payment apps): notification-order-created-payable. A store that takes cash alone makes no call for it.
 */
import type { Capacity } from "@scalius/shared/capacity";

export interface Budget {
  d1Calls?: number;
  d1Statements?: number;
  externalFetches?: number;
  /**
   * Rows written, the cost D1 bills ($1 a million; reads are $0.001): SQLite's rows changed, triggers'
   * writes included. D1 also bills the index entries of each row (docs/SCALE.md has the measured multiplier).
   */
  rowsWritten?: number;
  /** Rows read (plan estimate: rows returned plus every scanned table's rows). */
  rowsRead?: number;
  /** Full table scans in the executed plans: a scan reads more rows with every row the table gains. */
  fullScans?: number;
  /** A steady state's mean rows written per run (the idle cron tick is paid a thousand times a day, whatever the store sells). */
  meanRowsWritten?: number;
  meanRowsRead?: number;
}

export const BUDGETS: Record<Capacity, Record<string, Budget>> = {
  small: {
    // Cart check, 20 lines, one bundled app drawing under each line (2026-11-23): one run of the app for the
    // whole cart (never one per line) and one run of its own pricing for the offers; no write.
    "cart-check-20-lines-line-app": { d1Calls: 11, d1Statements: 19, externalFetches: 0, rowsWritten: 1, rowsRead: 168, fullScans: 2 },
    // Cart check, 20 lines, a code and a chosen delivery, one discount app (2026-11-23): the cart page's discounts
    // ride the check (no separate preview request): the one discount authority, then the app's facts and run; no write.
    "cart-check-20-code-app": { d1Calls: 13, d1Statements: 27, externalFetches: 0, rowsWritten: 1, rowsRead: 170, fullScans: 2 },
    // Cart check, a 3-item kit beside two plain lines (2026-11-23): the kit line answers its items from the
    // check's own statements (the items' products, SKUs and options ride them); no statement of its own.
    "cart-check-kit": { d1Calls: 9, d1Statements: 9, externalFetches: 0, rowsWritten: 1, rowsRead: 18, fullScans: 2 },
    "staff-sign-in": { d1Calls: 9, d1Statements: 9, externalFetches: 0, rowsWritten: 5, rowsRead: 7, fullScans: 0 },
    // rowsRead grows with the bundled apps a deployment ships (the AI assistant,
    // Noor and the Bangladesh pack today), and so do the setup guide's and the cron ticks' below.
    "staff-sign-up": { d1Calls: 5, d1Statements: 5, externalFetches: 0, rowsWritten: 3, rowsRead: 10, fullScans: 17 },
    "customer-otp-request": { d1Calls: 14, d1Statements: 16, externalFetches: 0, rowsWritten: 8, rowsRead: 15, fullScans: 1 },
    "customer-otp-verify": { d1Calls: 7, d1Statements: 12, externalFetches: 0, rowsWritten: 12, rowsRead: 3, fullScans: 1 },
    "account-summary": { d1Calls: 12, d1Statements: 13, externalFetches: 0, rowsWritten: 0, rowsRead: 10, fullScans: 0 },
    "account-summary-300": { d1Calls: 12, d1Statements: 13, externalFetches: 0, rowsWritten: 0, rowsRead: 10, fullScans: 0 },
    "checkout-3-commit-signed-in": { d1Calls: 12, d1Statements: 61, externalFetches: 0, rowsWritten: 46, rowsRead: 56, fullScans: 19 },
    "order-refund-signed-in": { d1Calls: 23, d1Statements: 44, externalFetches: 0, rowsWritten: 22, rowsRead: 22, fullScans: 2 },
    "order-refund-signed-in-300": { d1Calls: 23, d1Statements: 44, externalFetches: 0, rowsWritten: 22, rowsRead: 22, fullScans: 2 },
    // The seeded store publishes its theme (a store's own saved theme): the theme row is read by the
    // layout and the homepage, rowsRead 41 -> 43 here and 1 more on the product, category and search pages.
    // The cards' delivery line, one row for the page, is a statement of its own in the cards' batch (1 more, and
    // the row it returns, here, with named products, and on the category and search pages; no round trip): inside each card
    // statement its subqueries took the homepage's over the CTE-expansion bound.
    // One more statement of the home batch reads the top categories, only for category tiles whose merchant picked none (here one row).
    // The default home lists what is on sale besides the newest (Dec 26, 2026): 4 statements in the same batch, no round trip; 6 rows more, each scan of a one-row or empty table.
    "page-home-miss": { d1Calls: 11, d1Statements: 32, externalFetches: 0, rowsWritten: 0, rowsRead: 58, fullScans: 17 },
    "page-home-hit": { d1Calls: 1, d1Statements: 1, externalFetches: 0, rowsWritten: 0, rowsRead: 1, fullScans: 0 },
    // The same homepage, its hero naming two products and one that does not exist: the hero's image
    // and the named products' cards, photos and facts (4 statements, no round trip). The ids are a
    // primary-key SEARCH (product_buyer_state_scope_idx, is_public AND product_id), no scan; the 2 new
    // scans come from the card projection every list runs (EXPLAIN: store_currency, one row, and
    // inventory_locations, the channel gap by covering index, in the cards statement; attribute_values,
    // the swatches, in the facts statement).
    "page-home-miss-hero-products": { d1Calls: 11, d1Statements: 36, externalFetches: 0, rowsWritten: 0, rowsRead: 66, fullScans: 19 },
    "page-product-miss": { d1Calls: 19, d1Statements: 38, externalFetches: 0, rowsWritten: 0, rowsRead: 60, fullScans: 10 },
    "page-product-hit": { d1Calls: 1, d1Statements: 1, externalFetches: 0, rowsWritten: 0, rowsRead: 1, fullScans: 0 },
    "page-category-miss": { d1Calls: 6, d1Statements: 20, externalFetches: 0, rowsWritten: 0, rowsRead: 54, fullScans: 5 },
    "page-category-hit": { d1Calls: 1, d1Statements: 1, externalFetches: 0, rowsWritten: 0, rowsRead: 1, fullScans: 0 },
    "page-search-miss": { d1Calls: 6, d1Statements: 17, externalFetches: 0, rowsWritten: 0, rowsRead: 326, fullScans: 11 },
    "page-search-hit": { d1Calls: 1, d1Statements: 1, externalFetches: 0, rowsWritten: 0, rowsRead: 1, fullScans: 0 },
    "checkout-20-quote": { d1Calls: 14, d1Statements: 21, externalFetches: 0, rowsWritten: 2, rowsRead: 52, fullScans: 3 },
    "checkout-20-commit": { d1Calls: 12, d1Statements: 59, externalFetches: 0, rowsWritten: 173, rowsRead: 155, fullScans: 19 },
    "checkout-99-quote": { d1Calls: 15, d1Statements: 22, externalFetches: 0, rowsWritten: 2, rowsRead: 210, fullScans: 3 },
    "checkout-99-commit": { d1Calls: 12, d1Statements: 60, externalFetches: 0, rowsWritten: 726, rowsRead: 639, fullScans: 29 },
    // Two kits of three tracked items beside two plain lines: the same 14 calls as any commit
    // (the order route's one read holds the counters of the kits' items too).
    "checkout-kit-commit": { d1Calls: 12, d1Statements: 59, externalFetches: 0, rowsWritten: 71, rowsRead: 69, fullScans: 19 },
    "admin-order-list": { d1Calls: 3, d1Statements: 7, externalFetches: 0, rowsWritten: 0, rowsRead: 54, fullScans: 0 },
    "admin-order-page": { d1Calls: 20, d1Statements: 23, externalFetches: 0, rowsWritten: 0, rowsRead: 26, fullScans: 4 },
    "admin-tax-open": { d1Calls: 2, d1Statements: 5, externalFetches: 0, rowsWritten: 0, rowsRead: 23, fullScans: 2 },
    "admin-tax-settings": { d1Calls: 5, d1Statements: 7, externalFetches: 0, rowsWritten: 5, rowsRead: 16, fullScans: 1 },
    "admin-tax-class": { d1Calls: 5, d1Statements: 5, externalFetches: 0, rowsWritten: 5, rowsRead: 4, fullScans: 0 },
    "admin-tax-rate": { d1Calls: 5, d1Statements: 5, externalFetches: 0, rowsWritten: 5, rowsRead: 5, fullScans: 0 },
    "admin-tax-region": { d1Calls: 4, d1Statements: 8, externalFetches: 0, rowsWritten: 5, rowsRead: 13, fullScans: 1 },
    "admin-tax-products": { d1Calls: 3, d1Statements: 3, externalFetches: 0, rowsWritten: 0, rowsRead: 52, fullScans: 0 },
    "admin-tax-product": { d1Calls: 5, d1Statements: 18, externalFetches: 0, rowsWritten: 10, rowsRead: 13, fullScans: 2 },
    "admin-attributes-open": { d1Calls: 3, d1Statements: 5, externalFetches: 0, rowsWritten: 0, rowsRead: 72, fullScans: 2 },
    "admin-attribute-groups-open": { d1Calls: 2, d1Statements: 2, externalFetches: 0, rowsWritten: 0, rowsRead: 5, fullScans: 0 },
    "admin-attribute-save": { d1Calls: 6, d1Statements: 7, externalFetches: 0, rowsWritten: 5, rowsRead: 26, fullScans: 1 },
    "admin-attribute-values-save": { d1Calls: 6, d1Statements: 10, externalFetches: 0, rowsWritten: 46, rowsRead: 16, fullScans: 0 },
    "admin-attribute-create": { d1Calls: 6, d1Statements: 7, externalFetches: 0, rowsWritten: 17, rowsRead: 26, fullScans: 1 },
    "admin-attribute-trash": { d1Calls: 5, d1Statements: 7, externalFetches: 0, rowsWritten: 5, rowsRead: 6, fullScans: 0 },
    "admin-attribute-value-create": { d1Calls: 7, d1Statements: 7, externalFetches: 0, rowsWritten: 7, rowsRead: 5, fullScans: 0 },
    "admin-attribute-group-create": { d1Calls: 7, d1Statements: 7, externalFetches: 0, rowsWritten: 6, rowsRead: 9, fullScans: 0 },
    "admin-attribute-group-save": { d1Calls: 4, d1Statements: 5, externalFetches: 0, rowsWritten: 4, rowsRead: 4, fullScans: 0 },
    "admin-attribute-group-delete": { d1Calls: 4, d1Statements: 6, externalFetches: 0, rowsWritten: 4, rowsRead: 4, fullScans: 0 },
    "admin-attribute-set-open": { d1Calls: 2, d1Statements: 3, externalFetches: 0, rowsWritten: 0, rowsRead: 3, fullScans: 0 },
    "admin-attribute-set-save": { d1Calls: 5, d1Statements: 11, externalFetches: 0, rowsWritten: 17, rowsRead: 10, fullScans: 0 },
    "admin-shipping-open": { d1Calls: 6, d1Statements: 13, externalFetches: 0, rowsWritten: 0, rowsRead: 47, fullScans: 5 },
    "admin-shipping-zone-save": { d1Calls: 6, d1Statements: 23, externalFetches: 0, rowsWritten: 35, rowsRead: 13, fullScans: 0 },
    "admin-shipping-zone-create": { d1Calls: 7, d1Statements: 18, externalFetches: 0, rowsWritten: 17, rowsRead: 7, fullScans: 0 },
    "admin-shipping-zone-delete": { d1Calls: 4, d1Statements: 6, externalFetches: 0, rowsWritten: 30, rowsRead: 4, fullScans: 0 },
    "admin-shipping-pickup-save": { d1Calls: 6, d1Statements: 15, externalFetches: 0, rowsWritten: 11, rowsRead: 9, fullScans: 0 },
    "admin-shipping-profile-save": { d1Calls: 5, d1Statements: 13, externalFetches: 0, rowsWritten: 15, rowsRead: 9, fullScans: 0 },
    "admin-shipping-profile-create": { d1Calls: 7, d1Statements: 12, externalFetches: 0, rowsWritten: 12, rowsRead: 12, fullScans: 1 },
    "admin-shipping-profile-delete": { d1Calls: 5, d1Statements: 7, externalFetches: 0, rowsWritten: 10, rowsRead: 4, fullScans: 0 },
    "admin-suppliers-list": { d1Calls: 2, d1Statements: 3, externalFetches: 0, rowsWritten: 0, rowsRead: 3, fullScans: 0 },
    "admin-supplier-save": { d1Calls: 4, d1Statements: 4, externalFetches: 0, rowsWritten: 1, rowsRead: 4, fullScans: 0 },
    "admin-supplier-create": { d1Calls: 6, d1Statements: 6, externalFetches: 0, rowsWritten: 3, rowsRead: 4, fullScans: 0 },
    "admin-purchase-orders-list": { d1Calls: 2, d1Statements: 3, externalFetches: 0, rowsWritten: 0, rowsRead: 11, fullScans: 2 },
    "admin-purchase-order-open": { d1Calls: 2, d1Statements: 4, externalFetches: 0, rowsWritten: 0, rowsRead: 22, fullScans: 0 },
    "admin-purchase-order-create": { d1Calls: 11, d1Statements: 15, externalFetches: 0, rowsWritten: 23, rowsRead: 47, fullScans: 0 },
    "admin-purchase-order-save": { d1Calls: 7, d1Statements: 14, externalFetches: 0, rowsWritten: 41, rowsRead: 46, fullScans: 0 },
    "admin-purchase-order-order": { d1Calls: 8, d1Statements: 12, externalFetches: 0, rowsWritten: 1, rowsRead: 28, fullScans: 0 },
    "admin-purchase-order-receive": { d1Calls: 12, d1Statements: 65, externalFetches: 0, rowsWritten: 124, rowsRead: 180, fullScans: 4 },
    "admin-purchase-order-cancel": { d1Calls: 6, d1Statements: 9, externalFetches: 0, rowsWritten: 1, rowsRead: 25, fullScans: 0 },
    "admin-transfers-list": { d1Calls: 2, d1Statements: 3, externalFetches: 0, rowsWritten: 0, rowsRead: 11, fullScans: 2 },
    "admin-transfer-open": { d1Calls: 2, d1Statements: 4, externalFetches: 0, rowsWritten: 0, rowsRead: 42, fullScans: 0 },
    "admin-transfer-create": { d1Calls: 10, d1Statements: 14, externalFetches: 0, rowsWritten: 23, rowsRead: 46, fullScans: 0 },
    "admin-transfer-save": { d1Calls: 7, d1Statements: 13, externalFetches: 0, rowsWritten: 41, rowsRead: 45, fullScans: 0 },
    "admin-transfer-ship": { d1Calls: 14, d1Statements: 66, externalFetches: 0, rowsWritten: 104, rowsRead: 193, fullScans: 2 },
    "admin-transfer-receive": { d1Calls: 12, d1Statements: 64, externalFetches: 0, rowsWritten: 104, rowsRead: 192, fullScans: 2 },
    "admin-transfer-cancel": { d1Calls: 13, d1Statements: 65, externalFetches: 0, rowsWritten: 104, rowsRead: 193, fullScans: 2 },
    "admin-setup-guide": { d1Calls: 15, d1Statements: 19, externalFetches: 0, rowsWritten: 0, rowsRead: 2127, fullScans: 9 },
    "admin-order-list-deep": { d1Calls: 3, d1Statements: 7, externalFetches: 0, rowsWritten: 0, rowsRead: 53, fullScans: 0 },
    "admin-order-list-gift-cards": { d1Calls: 3, d1Statements: 7, externalFetches: 0, rowsWritten: 0, rowsRead: 53, fullScans: 0 },
    // The SKU picker (2026-11-23): a page walks the products' name index (no scan); a search reads its matches and scans the option values (no text index).
    "admin-sku-picker": { d1Calls: 4, d1Statements: 4, externalFetches: 0, rowsWritten: 0, rowsRead: 23, fullScans: 0 },
    "admin-sku-picker-search": { d1Calls: 4, d1Statements: 4, externalFetches: 0, rowsWritten: 0, rowsRead: 212, fullScans: 2 },
    "admin-bulk-edit-20": { d1Calls: 15, d1Statements: 52, externalFetches: 0, rowsWritten: 335, rowsRead: 441, fullScans: 15 },
    "admin-product-save": { d1Calls: 14, d1Statements: 34, externalFetches: 0, rowsWritten: 30, rowsRead: 249, fullScans: 4 },
    "order-status-change": { d1Calls: 15, d1Statements: 30, externalFetches: 0, rowsWritten: 8, rowsRead: 27, fullScans: 0 },
    "bulk-confirm": { d1Calls: 9, d1Statements: 76, externalFetches: 0, rowsWritten: 83, rowsRead: 49, fullScans: 0 },
    "bulk-confirm-repair": { d1Calls: 18, d1Statements: 96, externalFetches: 0, rowsWritten: 86, rowsRead: 71, fullScans: 11 },
    "bulk-cod-collect": { d1Calls: 35, d1Statements: 59, externalFetches: 0, rowsWritten: 10, rowsRead: 24, fullScans: 0 },
    "parcel-back-1": { d1Calls: 18, d1Statements: 49, externalFetches: 0, rowsWritten: 30, rowsRead: 27, fullScans: 3 },
    "parcel-back-10": { d1Calls: 18, d1Statements: 49, externalFetches: 0, rowsWritten: 133, rowsRead: 110, fullScans: 3 },
    "parcel-back-200": { d1Calls: 18, d1Statements: 49, externalFetches: 0, rowsWritten: 2368, rowsRead: 1840, fullScans: 3 },
    "parcel-again-1": { d1Calls: 14, d1Statements: 24, externalFetches: 0, rowsWritten: 7, rowsRead: 14, fullScans: 0 },
    "parcel-again-200": { d1Calls: 14, d1Statements: 24, externalFetches: 0, rowsWritten: 206, rowsRead: 810, fullScans: 0 },
    "order-refund": { d1Calls: 23, d1Statements: 44, externalFetches: 0, rowsWritten: 21, rowsRead: 22, fullScans: 2 },
    "order-refund-gift-card": { d1Calls: 23, d1Statements: 60, externalFetches: 0, rowsWritten: 22, rowsRead: 40, fullScans: 2 },
    "sku-stock-change": { d1Calls: 9, d1Statements: 17, externalFetches: 0, rowsWritten: 6, rowsRead: 14, fullScans: 2 },
    "market-currency-change": { d1Calls: 21, d1Statements: 28, externalFetches: 0, rowsWritten: 6672, rowsRead: 3357, fullScans: 3 },
    "cron-idle": { d1Calls: 10, d1Statements: 20, externalFetches: 0, rowsWritten: 92, rowsRead: 7020, fullScans: 7, meanRowsWritten: 0, meanRowsRead: 1.79 },
    "cron-nightly": { d1Calls: 26, d1Statements: 50, externalFetches: 0, rowsWritten: 198, rowsRead: 20318, fullScans: 38 },
    "drain-busy": { d1Calls: 8, d1Statements: 19, externalFetches: 0, rowsWritten: 13, rowsRead: 620, fullScans: 13 },
    "drain-idle-pages": { d1Calls: 10, d1Statements: 12, externalFetches: 0, rowsWritten: 2, rowsRead: 3, fullScans: 0 },
    "order-3-line-commit": { d1Calls: 12, d1Statements: 59, externalFetches: 0, rowsWritten: 54, rowsRead: 53, fullScans: 19 },
    "order-lifecycle": { d1Calls: 12, d1Statements: 59, externalFetches: 0, rowsWritten: 54, rowsRead: 53, fullScans: 19 },
    "bulk-run-chunk": { d1Calls: 6, d1Statements: 195, externalFetches: 0, rowsWritten: 460, rowsRead: 276, fullScans: 2 },
    "order-3-line-commit-tracking": { d1Calls: 23, d1Statements: 85, externalFetches: 3, rowsWritten: 65, rowsRead: 80, fullScans: 19 },
    "payment-webhook-confirmed": { d1Calls: 27, d1Statements: 53, externalFetches: 1, rowsWritten: 17, rowsRead: 35, fullScans: 0 },
    "notification-order-created": { d1Calls: 9, d1Statements: 20, externalFetches: 0, rowsWritten: 10, rowsRead: 14, fullScans: 3 },
    "notification-order-created-payable": { d1Calls: 13, d1Statements: 25, externalFetches: 0, rowsWritten: 11, rowsRead: 19, fullScans: 3 },
    "event-drain-5-apps-3-webhooks": { d1Calls: 23, d1Statements: 38, externalFetches: 3, rowsWritten: 567, rowsRead: 867, fullScans: 0 },
    "event-drain-lapsed-backlog": { d1Calls: 21, d1Statements: 32, externalFetches: 2, rowsWritten: 12, rowsRead: 16, fullScans: 0 },
    "event-drain-lapsed-backlog-5-apps-3-webhooks": { d1Calls: 30, d1Statements: 48, externalFetches: 3, rowsWritten: 39, rowsRead: 53, fullScans: 0 },
    "order-3-line-commit-subscribers-0": { d1Calls: 12, d1Statements: 59, externalFetches: 0, rowsWritten: 54, rowsRead: 53, fullScans: 19 },
    "order-3-line-commit-subscribers-3": { d1Calls: 25, d1Statements: 77, externalFetches: 2, rowsWritten: 75, rowsRead: 77, fullScans: 19 },
    "order-3-line-commit-subscribers-8": { d1Calls: 25, d1Statements: 77, externalFetches: 2, rowsWritten: 85, rowsRead: 97, fullScans: 19 },
    "order-status-change-subscribers-1": { d1Calls: 23, d1Statements: 42, externalFetches: 1, rowsWritten: 15, rowsRead: 37, fullScans: 0 },
    "order-refund-subscribers-1": { d1Calls: 35, d1Statements: 64, externalFetches: 2, rowsWritten: 51, rowsRead: 53, fullScans: 2 },
    "order-status-change-subscribers-3": { d1Calls: 26, d1Statements: 47, externalFetches: 2, rowsWritten: 20, rowsRead: 44, fullScans: 0 },
    "order-refund-subscribers-3": { d1Calls: 34, d1Statements: 62, externalFetches: 2, rowsWritten: 63, rowsRead: 73, fullScans: 2 },
    "order-3-line-commit-app-subscriber": { d1Calls: 22, d1Statements: 73, externalFetches: 0, rowsWritten: 61, rowsRead: 62, fullScans: 19 },
    "order-cancel-stock-subscribers-0": { d1Calls: 20, d1Statements: 51, externalFetches: 0, rowsWritten: 22, rowsRead: 45, fullScans: 5 },
    "order-full-refund-cancel-subscribers-0": { d1Calls: 25, d1Statements: 61, externalFetches: 0, rowsWritten: 32, rowsRead: 46, fullScans: 4 },
    "order-cancel-stock-subscribers-1": { d1Calls: 32, d1Statements: 70, externalFetches: 2, rowsWritten: 39, rowsRead: 65, fullScans: 5 },
    "order-full-refund-cancel-subscribers-1": { d1Calls: 37, d1Statements: 80, externalFetches: 2, rowsWritten: 69, rowsRead: 81, fullScans: 4 },
    "order-cancel-stock-subscribers-3": { d1Calls: 31, d1Statements: 68, externalFetches: 2, rowsWritten: 43, rowsRead: 69, fullScans: 5 },
    "order-full-refund-cancel-subscribers-3": { d1Calls: 36, d1Statements: 77, externalFetches: 2, rowsWritten: 83, rowsRead: 104, fullScans: 4 },
  },
  standard: {
    // Cart check, 20 lines, one bundled app drawing under each line (2026-11-23): one run of the app for the
    // whole cart (never one per line) and one run of its own pricing for the offers; no write.
    "cart-check-20-lines-line-app": { d1Calls: 11, d1Statements: 19, externalFetches: 0, rowsWritten: 1, rowsRead: 168, fullScans: 2 },
    // Cart check, 20 lines, a code and a chosen delivery, one discount app (2026-11-23): the cart page's discounts
    // ride the check (no separate preview request): the one discount authority, then the app's facts and run; no write.
    "cart-check-20-code-app": { d1Calls: 13, d1Statements: 27, externalFetches: 0, rowsWritten: 1, rowsRead: 170, fullScans: 2 },
    // Cart check, a 3-item kit beside two plain lines (2026-11-23): the kit line answers its items from the
    // check's own statements (the items' products, SKUs and options ride them); no statement of its own.
    "cart-check-kit": { d1Calls: 9, d1Statements: 9, externalFetches: 0, rowsWritten: 1, rowsRead: 18, fullScans: 2 },
    "staff-sign-in": { d1Calls: 9, d1Statements: 9, externalFetches: 0, rowsWritten: 5, rowsRead: 7, fullScans: 0 },
    // rowsRead grows with the bundled apps a deployment ships (the AI assistant,
    // Noor and the Bangladesh pack today), and so do the setup guide's and the cron ticks' below.
    "staff-sign-up": { d1Calls: 5, d1Statements: 5, externalFetches: 0, rowsWritten: 3, rowsRead: 10, fullScans: 17 },
    "customer-otp-request": { d1Calls: 14, d1Statements: 16, externalFetches: 0, rowsWritten: 8, rowsRead: 15, fullScans: 1 },
    "customer-otp-verify": { d1Calls: 7, d1Statements: 12, externalFetches: 0, rowsWritten: 12, rowsRead: 3, fullScans: 1 },
    "account-summary": { d1Calls: 12, d1Statements: 13, externalFetches: 0, rowsWritten: 0, rowsRead: 10, fullScans: 0 },
    "account-summary-300": { d1Calls: 12, d1Statements: 13, externalFetches: 0, rowsWritten: 0, rowsRead: 10, fullScans: 0 },
    "checkout-3-commit-signed-in": { d1Calls: 12, d1Statements: 61, externalFetches: 0, rowsWritten: 46, rowsRead: 56, fullScans: 19 },
    "order-refund-signed-in": { d1Calls: 23, d1Statements: 44, externalFetches: 0, rowsWritten: 22, rowsRead: 22, fullScans: 2 },
    "order-refund-signed-in-300": { d1Calls: 23, d1Statements: 44, externalFetches: 0, rowsWritten: 22, rowsRead: 22, fullScans: 2 },
    // The seeded store publishes its theme (a store's own saved theme): the theme row is read by the
    // layout and the homepage, rowsRead 41 -> 43 here and 1 more on the product, category and search pages.
    // One more statement of the home batch reads the top categories, only for category tiles whose merchant picked none (here one row).
    // The default home lists what is on sale besides the newest (Dec 26, 2026): 4 statements in the same batch, no round trip; 6 rows more, each scan of a one-row or empty table.
    "page-home-miss": { d1Calls: 11, d1Statements: 32, externalFetches: 0, rowsWritten: 0, rowsRead: 58, fullScans: 17 },
    "page-home-hit": { d1Calls: 1, d1Statements: 1, externalFetches: 0, rowsWritten: 0, rowsRead: 1, fullScans: 0 },
    // The same homepage, its hero naming two products and one that does not exist: the hero's image
    // and the named products' cards, photos and facts (4 statements, no round trip). The ids are a
    // primary-key SEARCH (product_buyer_state_scope_idx, is_public AND product_id), no scan; the 2 new
    // scans come from the card projection every list runs (EXPLAIN: store_currency, one row, and
    // inventory_locations, the channel gap by covering index, in the cards statement; attribute_values,
    // the swatches, in the facts statement).
    "page-home-miss-hero-products": { d1Calls: 11, d1Statements: 36, externalFetches: 0, rowsWritten: 0, rowsRead: 66, fullScans: 19 },
    "page-product-miss": { d1Calls: 19, d1Statements: 38, externalFetches: 0, rowsWritten: 0, rowsRead: 60, fullScans: 10 },
    "page-product-hit": { d1Calls: 1, d1Statements: 1, externalFetches: 0, rowsWritten: 0, rowsRead: 1, fullScans: 0 },
    "page-category-miss": { d1Calls: 6, d1Statements: 20, externalFetches: 0, rowsWritten: 0, rowsRead: 54, fullScans: 5 },
    "page-category-hit": { d1Calls: 1, d1Statements: 1, externalFetches: 0, rowsWritten: 0, rowsRead: 1, fullScans: 0 },
    "page-search-miss": { d1Calls: 6, d1Statements: 17, externalFetches: 0, rowsWritten: 0, rowsRead: 326, fullScans: 11 },
    "page-search-hit": { d1Calls: 1, d1Statements: 1, externalFetches: 0, rowsWritten: 0, rowsRead: 1, fullScans: 0 },
    "checkout-20-quote": { d1Calls: 14, d1Statements: 21, externalFetches: 0, rowsWritten: 2, rowsRead: 52, fullScans: 3 },
    "checkout-20-commit": { d1Calls: 12, d1Statements: 59, externalFetches: 0, rowsWritten: 173, rowsRead: 155, fullScans: 19 },
    "checkout-99-quote": { d1Calls: 15, d1Statements: 22, externalFetches: 0, rowsWritten: 2, rowsRead: 210, fullScans: 3 },
    "checkout-99-commit": { d1Calls: 12, d1Statements: 60, externalFetches: 0, rowsWritten: 726, rowsRead: 639, fullScans: 29 },
    // Two kits of three tracked items beside two plain lines: the same 14 calls as any commit
    // (the order route's one read holds the counters of the kits' items too).
    "checkout-kit-commit": { d1Calls: 12, d1Statements: 59, externalFetches: 0, rowsWritten: 71, rowsRead: 69, fullScans: 19 },
    "admin-order-list": { d1Calls: 3, d1Statements: 7, externalFetches: 0, rowsWritten: 0, rowsRead: 54, fullScans: 0 },
    "admin-order-page": { d1Calls: 20, d1Statements: 23, externalFetches: 0, rowsWritten: 0, rowsRead: 26, fullScans: 4 },
    "admin-tax-open": { d1Calls: 2, d1Statements: 5, externalFetches: 0, rowsWritten: 0, rowsRead: 23, fullScans: 2 },
    "admin-tax-settings": { d1Calls: 5, d1Statements: 7, externalFetches: 0, rowsWritten: 5, rowsRead: 16, fullScans: 1 },
    "admin-tax-class": { d1Calls: 5, d1Statements: 5, externalFetches: 0, rowsWritten: 5, rowsRead: 4, fullScans: 0 },
    "admin-tax-rate": { d1Calls: 5, d1Statements: 5, externalFetches: 0, rowsWritten: 5, rowsRead: 5, fullScans: 0 },
    "admin-tax-region": { d1Calls: 4, d1Statements: 8, externalFetches: 0, rowsWritten: 5, rowsRead: 13, fullScans: 1 },
    "admin-tax-products": { d1Calls: 3, d1Statements: 3, externalFetches: 0, rowsWritten: 0, rowsRead: 52, fullScans: 0 },
    "admin-tax-product": { d1Calls: 5, d1Statements: 18, externalFetches: 0, rowsWritten: 10, rowsRead: 13, fullScans: 2 },
    "admin-attributes-open": { d1Calls: 3, d1Statements: 5, externalFetches: 0, rowsWritten: 0, rowsRead: 72, fullScans: 2 },
    "admin-attribute-groups-open": { d1Calls: 2, d1Statements: 2, externalFetches: 0, rowsWritten: 0, rowsRead: 5, fullScans: 0 },
    "admin-attribute-save": { d1Calls: 6, d1Statements: 7, externalFetches: 0, rowsWritten: 5, rowsRead: 26, fullScans: 1 },
    "admin-attribute-values-save": { d1Calls: 6, d1Statements: 10, externalFetches: 0, rowsWritten: 46, rowsRead: 16, fullScans: 0 },
    "admin-attribute-create": { d1Calls: 6, d1Statements: 7, externalFetches: 0, rowsWritten: 17, rowsRead: 26, fullScans: 1 },
    "admin-attribute-trash": { d1Calls: 5, d1Statements: 7, externalFetches: 0, rowsWritten: 5, rowsRead: 6, fullScans: 0 },
    "admin-attribute-value-create": { d1Calls: 7, d1Statements: 7, externalFetches: 0, rowsWritten: 7, rowsRead: 5, fullScans: 0 },
    "admin-attribute-group-create": { d1Calls: 7, d1Statements: 7, externalFetches: 0, rowsWritten: 6, rowsRead: 9, fullScans: 0 },
    "admin-attribute-group-save": { d1Calls: 4, d1Statements: 5, externalFetches: 0, rowsWritten: 4, rowsRead: 4, fullScans: 0 },
    "admin-attribute-group-delete": { d1Calls: 4, d1Statements: 6, externalFetches: 0, rowsWritten: 4, rowsRead: 4, fullScans: 0 },
    "admin-attribute-set-open": { d1Calls: 2, d1Statements: 3, externalFetches: 0, rowsWritten: 0, rowsRead: 3, fullScans: 0 },
    "admin-attribute-set-save": { d1Calls: 5, d1Statements: 11, externalFetches: 0, rowsWritten: 17, rowsRead: 10, fullScans: 0 },
    "admin-shipping-open": { d1Calls: 6, d1Statements: 13, externalFetches: 0, rowsWritten: 0, rowsRead: 47, fullScans: 5 },
    "admin-shipping-zone-save": { d1Calls: 6, d1Statements: 23, externalFetches: 0, rowsWritten: 35, rowsRead: 13, fullScans: 0 },
    "admin-shipping-zone-create": { d1Calls: 7, d1Statements: 18, externalFetches: 0, rowsWritten: 17, rowsRead: 7, fullScans: 0 },
    "admin-shipping-zone-delete": { d1Calls: 4, d1Statements: 6, externalFetches: 0, rowsWritten: 30, rowsRead: 4, fullScans: 0 },
    "admin-shipping-pickup-save": { d1Calls: 6, d1Statements: 15, externalFetches: 0, rowsWritten: 11, rowsRead: 9, fullScans: 0 },
    "admin-shipping-profile-save": { d1Calls: 5, d1Statements: 13, externalFetches: 0, rowsWritten: 15, rowsRead: 9, fullScans: 0 },
    "admin-shipping-profile-create": { d1Calls: 7, d1Statements: 12, externalFetches: 0, rowsWritten: 12, rowsRead: 12, fullScans: 1 },
    "admin-shipping-profile-delete": { d1Calls: 5, d1Statements: 7, externalFetches: 0, rowsWritten: 10, rowsRead: 4, fullScans: 0 },
    "admin-suppliers-list": { d1Calls: 2, d1Statements: 3, externalFetches: 0, rowsWritten: 0, rowsRead: 3, fullScans: 0 },
    "admin-supplier-save": { d1Calls: 4, d1Statements: 4, externalFetches: 0, rowsWritten: 1, rowsRead: 4, fullScans: 0 },
    "admin-supplier-create": { d1Calls: 6, d1Statements: 6, externalFetches: 0, rowsWritten: 3, rowsRead: 4, fullScans: 0 },
    "admin-purchase-orders-list": { d1Calls: 2, d1Statements: 3, externalFetches: 0, rowsWritten: 0, rowsRead: 11, fullScans: 2 },
    "admin-purchase-order-open": { d1Calls: 2, d1Statements: 4, externalFetches: 0, rowsWritten: 0, rowsRead: 22, fullScans: 0 },
    "admin-purchase-order-create": { d1Calls: 11, d1Statements: 15, externalFetches: 0, rowsWritten: 23, rowsRead: 47, fullScans: 0 },
    "admin-purchase-order-save": { d1Calls: 7, d1Statements: 14, externalFetches: 0, rowsWritten: 41, rowsRead: 46, fullScans: 0 },
    "admin-purchase-order-order": { d1Calls: 8, d1Statements: 12, externalFetches: 0, rowsWritten: 1, rowsRead: 28, fullScans: 0 },
    "admin-purchase-order-receive": { d1Calls: 12, d1Statements: 65, externalFetches: 0, rowsWritten: 124, rowsRead: 180, fullScans: 4 },
    "admin-purchase-order-cancel": { d1Calls: 6, d1Statements: 9, externalFetches: 0, rowsWritten: 1, rowsRead: 25, fullScans: 0 },
    "admin-transfers-list": { d1Calls: 2, d1Statements: 3, externalFetches: 0, rowsWritten: 0, rowsRead: 11, fullScans: 2 },
    "admin-transfer-open": { d1Calls: 2, d1Statements: 4, externalFetches: 0, rowsWritten: 0, rowsRead: 42, fullScans: 0 },
    "admin-transfer-create": { d1Calls: 10, d1Statements: 14, externalFetches: 0, rowsWritten: 23, rowsRead: 46, fullScans: 0 },
    "admin-transfer-save": { d1Calls: 7, d1Statements: 13, externalFetches: 0, rowsWritten: 41, rowsRead: 45, fullScans: 0 },
    "admin-transfer-ship": { d1Calls: 14, d1Statements: 66, externalFetches: 0, rowsWritten: 104, rowsRead: 193, fullScans: 2 },
    "admin-transfer-receive": { d1Calls: 12, d1Statements: 64, externalFetches: 0, rowsWritten: 104, rowsRead: 192, fullScans: 2 },
    "admin-transfer-cancel": { d1Calls: 13, d1Statements: 65, externalFetches: 0, rowsWritten: 104, rowsRead: 193, fullScans: 2 },
    "admin-setup-guide": { d1Calls: 15, d1Statements: 19, externalFetches: 0, rowsWritten: 0, rowsRead: 2127, fullScans: 9 },
    "admin-order-list-deep": { d1Calls: 3, d1Statements: 7, externalFetches: 0, rowsWritten: 0, rowsRead: 53, fullScans: 0 },
    "admin-order-list-gift-cards": { d1Calls: 3, d1Statements: 7, externalFetches: 0, rowsWritten: 0, rowsRead: 53, fullScans: 0 },
    // The SKU picker (2026-11-23): a page walks the products' name index (no scan); a search reads its matches and scans the option values (no text index).
    "admin-sku-picker": { d1Calls: 4, d1Statements: 4, externalFetches: 0, rowsWritten: 0, rowsRead: 23, fullScans: 0 },
    "admin-sku-picker-search": { d1Calls: 4, d1Statements: 4, externalFetches: 0, rowsWritten: 0, rowsRead: 212, fullScans: 2 },
    "admin-bulk-edit-20": { d1Calls: 15, d1Statements: 97, externalFetches: 0, rowsWritten: 815, rowsRead: 501, fullScans: 15 },
    "admin-product-save": { d1Calls: 14, d1Statements: 34, externalFetches: 0, rowsWritten: 30, rowsRead: 249, fullScans: 4 },
    "order-status-change": { d1Calls: 15, d1Statements: 30, externalFetches: 0, rowsWritten: 8, rowsRead: 27, fullScans: 0 },
    "bulk-confirm": { d1Calls: 87, d1Statements: 438, externalFetches: 0, rowsWritten: 420, rowsRead: 265, fullScans: 0 },
    "bulk-confirm-repair": { d1Calls: 94, d1Statements: 278, externalFetches: 0, rowsWritten: 183, rowsRead: 167, fullScans: 11 },
    "bulk-cod-collect": { d1Calls: 483, d1Statements: 843, externalFetches: 0, rowsWritten: 150, rowsRead: 332, fullScans: 0 },
    "parcel-back-1": { d1Calls: 18, d1Statements: 49, externalFetches: 0, rowsWritten: 30, rowsRead: 27, fullScans: 3 },
    "parcel-back-10": { d1Calls: 18, d1Statements: 49, externalFetches: 0, rowsWritten: 133, rowsRead: 110, fullScans: 3 },
    "parcel-back-200": { d1Calls: 18, d1Statements: 49, externalFetches: 0, rowsWritten: 2368, rowsRead: 1840, fullScans: 3 },
    "parcel-again-1": { d1Calls: 14, d1Statements: 24, externalFetches: 0, rowsWritten: 7, rowsRead: 14, fullScans: 0 },
    "parcel-again-200": { d1Calls: 14, d1Statements: 24, externalFetches: 0, rowsWritten: 206, rowsRead: 810, fullScans: 0 },
    "order-refund": { d1Calls: 23, d1Statements: 44, externalFetches: 0, rowsWritten: 21, rowsRead: 22, fullScans: 2 },
    "order-refund-gift-card": { d1Calls: 23, d1Statements: 60, externalFetches: 0, rowsWritten: 22, rowsRead: 40, fullScans: 2 },
    "sku-stock-change": { d1Calls: 9, d1Statements: 17, externalFetches: 0, rowsWritten: 6, rowsRead: 14, fullScans: 2 },
    "market-currency-change": { d1Calls: 21, d1Statements: 30, externalFetches: 0, rowsWritten: 20006, rowsRead: 10024, fullScans: 3 },
    "cron-idle": { d1Calls: 52, d1Statements: 78, externalFetches: 0, rowsWritten: 96, rowsRead: 7035, fullScans: 16, meanRowsWritten: 0, meanRowsRead: 1.84 },
    "cron-nightly": { d1Calls: 32, d1Statements: 346, externalFetches: 0, rowsWritten: 198, rowsRead: 20992, fullScans: 38 },
    "drain-busy": { d1Calls: 9, d1Statements: 26, externalFetches: 0, rowsWritten: 15, rowsRead: 632, fullScans: 15 },
    "drain-idle-pages": { d1Calls: 66, d1Statements: 94, externalFetches: 0, rowsWritten: 116, rowsRead: 7615, fullScans: 16 },
    "order-3-line-commit": { d1Calls: 12, d1Statements: 59, externalFetches: 0, rowsWritten: 54, rowsRead: 53, fullScans: 19 },
    "order-lifecycle": { d1Calls: 12, d1Statements: 59, externalFetches: 0, rowsWritten: 54, rowsRead: 53, fullScans: 19 },
    "bulk-run-chunk": { d1Calls: 6, d1Statements: 195, externalFetches: 0, rowsWritten: 460, rowsRead: 276, fullScans: 2 },
    "order-3-line-commit-tracking": { d1Calls: 23, d1Statements: 85, externalFetches: 3, rowsWritten: 65, rowsRead: 80, fullScans: 19 },
    "payment-webhook-confirmed": { d1Calls: 27, d1Statements: 53, externalFetches: 1, rowsWritten: 17, rowsRead: 35, fullScans: 0 },
    "notification-order-created": { d1Calls: 9, d1Statements: 20, externalFetches: 0, rowsWritten: 10, rowsRead: 14, fullScans: 3 },
    "notification-order-created-payable": { d1Calls: 13, d1Statements: 25, externalFetches: 0, rowsWritten: 11, rowsRead: 19, fullScans: 3 },
    "event-drain-5-apps-3-webhooks": { d1Calls: 106, d1Statements: 164, externalFetches: 25, rowsWritten: 825, rowsRead: 974, fullScans: 0 },
    "event-drain-lapsed-backlog": { d1Calls: 94, d1Statements: 137, externalFetches: 10, rowsWritten: 60, rowsRead: 90, fullScans: 0 },
    "event-drain-lapsed-backlog-5-apps-3-webhooks": { d1Calls: 161, d1Statements: 237, externalFetches: 25, rowsWritten: 225, rowsRead: 304, fullScans: 0 },
    "order-3-line-commit-subscribers-0": { d1Calls: 12, d1Statements: 59, externalFetches: 0, rowsWritten: 54, rowsRead: 53, fullScans: 19 },
    "order-3-line-commit-subscribers-3": { d1Calls: 39, d1Statements: 100, externalFetches: 6, rowsWritten: 87, rowsRead: 96, fullScans: 19 },
    "order-3-line-commit-subscribers-8": { d1Calls: 69, d1Statements: 150, externalFetches: 16, rowsWritten: 127, rowsRead: 156, fullScans: 19 },
    "order-status-change-subscribers-1": { d1Calls: 23, d1Statements: 42, externalFetches: 1, rowsWritten: 15, rowsRead: 37, fullScans: 0 },
    "order-refund-subscribers-1": { d1Calls: 52, d1Statements: 92, externalFetches: 6, rowsWritten: 63, rowsRead: 78, fullScans: 2 },
    "order-status-change-subscribers-3": { d1Calls: 29, d1Statements: 52, externalFetches: 3, rowsWritten: 23, rowsRead: 47, fullScans: 0 },
    "order-refund-subscribers-3": { d1Calls: 88, d1Statements: 152, externalFetches: 18, rowsWritten: 111, rowsRead: 150, fullScans: 2 },
    "order-3-line-commit-app-subscriber": { d1Calls: 22, d1Statements: 73, externalFetches: 0, rowsWritten: 61, rowsRead: 62, fullScans: 19 },
    "order-cancel-stock-subscribers-0": { d1Calls: 20, d1Statements: 51, externalFetches: 0, rowsWritten: 22, rowsRead: 45, fullScans: 5 },
    "order-full-refund-cancel-subscribers-0": { d1Calls: 25, d1Statements: 61, externalFetches: 0, rowsWritten: 32, rowsRead: 46, fullScans: 4 },
    "order-cancel-stock-subscribers-1": { d1Calls: 32, d1Statements: 70, externalFetches: 2, rowsWritten: 39, rowsRead: 65, fullScans: 5 },
    "order-full-refund-cancel-subscribers-1": { d1Calls: 58, d1Statements: 116, externalFetches: 7, rowsWritten: 84, rowsRead: 113, fullScans: 4 },
    "order-cancel-stock-subscribers-3": { d1Calls: 45, d1Statements: 91, externalFetches: 6, rowsWritten: 55, rowsRead: 91, fullScans: 5 },
    "order-full-refund-cancel-subscribers-3": { d1Calls: 100, d1Statements: 186, externalFetches: 21, rowsWritten: 140, rowsRead: 197, fullScans: 4 },
  },
};

/**
 * Buyer order reads (2026-11-22): the most D1 calls and statements the receipt and the
 * account order read may use, measured on the migrated SQLite schema with three online
 * methods enabled (storefront-orders/buyer-order-view.d1.test.ts; not this harness, which
 * seeds no app gateways). Deciding the payment the buyer may make costs an unpaid checkout's
 * receipt 8 calls over mono-repo's 16 and its account order 4 over mono-repo's 15, whatever
 * the number of methods; a paid order's receipt and the status poll read what mono-repo read.
 */
export const BUYER_ORDER_READ_BUDGETS = {
  receiptUnpaidThreeMethods: { d1Calls: 24, d1Statements: 26 },
  accountUnpaidThreeMethods: { d1Calls: 19, d1Statements: 26 },
  receiptPaid: { d1Calls: 17, d1Statements: 19 },
  receiptPoll: { d1Calls: 16, d1Statements: 18 },
} as const;

/**
 * A kit's order with an add-on and an app drawing under each row (2026-11-23, wave 3 k1,
 * storefront-orders/order-line-slot.d1.test.ts, recorded exactly): one run per slot the app
 * draws, never one per row, only when the page's own read asks (`buyerUi=run`): neither form of
 * the status poll (`paymentRecovery=omit`, or `include` when the page asks about a retry) runs one.
 * The account order reads its lines' delivery messages (2026-11-24, wave 3 k2): one statement,
 * two when the order has one (its lines, for a split kit item's shared message).
 * Both orders read the buyer's reviews as two indexed statements of one batch (2026-12-25): +1 statement, no call.
 * An app's runs are counted on the rate limiter, not in the database (2026-12-25): 2 calls less a run.
 * The order is cash on delivery: each read that offers a payment takes two more (2026-12-25, pay
 * links) for the store's online methods, since a placed cash order may be paid online too.
 */
export const BUYER_ORDER_KIT_APP_READ_BUDGETS = {
  receiptKitApp: { d1Calls: 23, d1Statements: 26 },
  receiptKitAppPoll: { d1Calls: 21, d1Statements: 24 },
  receiptKitAppRetryPoll: { d1Calls: 23, d1Statements: 26 },
  accountKitApp: { d1Calls: 19, d1Statements: 27 },
} as const;

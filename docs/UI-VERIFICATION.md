# UI verification across core, themes and plugins

Use this when you audit or change a buyer or merchant journey. What you verify is a **composed journey in a named state**, not a component, a test count or a screenshot. The [storefront quality harness](STOREFRONT-QUALITY.md) and the [dashboard one](ADMIN-QUALITY.md) help, and do not replace it.

## Start from the failure class

For each defect, name what the user expects, the rule that was broken, who owns that rule and who else depends on it. Then check another consumer and another transition that could break the same rule.

| Example | Rule | Also check |
| --- | --- | --- |
| Tabs cover the header after scrolling | Visible controls stay reachable below the active sticky bars | Other headers, product bars, catalogue filters, cart summaries, anchors, resize, overlays |
| Edit then restore still asks to save | Unsaved state compares normalized current values with the saved ones | Rich text, numbers, collections, undo and redo, failed saves, conflict recovery |
| Buy now removes an existing cart line | A cart change follows the buyer's action and keeps other lines | Add A then Buy B gives A+B, quantity limits, reload and back, checkout recovery, lines added during checkout |
| Delivery text disagrees between surfaces | A price or promise comes from the quote that applies | Free delivery, app rates, markets, zones without delivery, old copy the merchant wrote |

Do not change the merchant's words to match a quote, and do not call the difference a pricing defect: record who owns the claim. A notification permission and a running AudioContext do not prove that the system made a sound.

## Model the journey first

Before reading the proposed fix, write down the role, route, theme and app release, preview or published, viewport, input method, language and direction, the data, the ordered actions and the expected outcome.

1. **Composition.** Use the real host with the packed app, its stylesheet, islands and core embeds. An isolated SDK render or synthetic HTML proves only its own contract. Built-in templates belong to the same list.
2. **Transitions.** Load, scroll into and out of pinned states, open and close, select, edit and revert, save and reload, back and forward. Check before hydration and after late content where it matters. Keep session state: a harness that clears storage at every navigation cannot verify recovery.
3. **Boundary data.** Empty, one and many items; long Bangla labels; right to left; missing, portrait and wide media; unavailable SKUs; slow, rejected and conflicting answers. Use a local backend for orders, payments and injected faults.
4. **Combinations.** Sample pairs, then test the risky triples and sequences. Always: app header + product bars + scroll; right to left + overflowing tabs + narrow screen; existing cart + Buy now + interrupted checkout; edit + revert + navigation. Use real breakpoints and short heights, not device names.
5. **Independent review.** Give the reviewer the requirements, contracts and failing evidence before the fix. Ask for counterexamples and look at some passing states too. A review is judgment, not evidence that something ran.

## Check outcomes

| Property | What you must see |
| --- | --- |
| Geometry and input | Intended controls are visible and take pointer and keyboard input; content clears the sticky bars really in the way. Overlays and nested containers overlap on purpose: check declared layers, not every crossing rectangle. |
| Anchors and focus | The selected section and the focused control are visible after navigation. A modal keeps focus inside; Escape and closing give focus back and release the scroll lock. Nonmodal popovers follow their own rules. |
| Media and density | A fit-mode preview shows the whole asset undistorted. Empty and dense states keep clear actions and manageable scrolling. |
| Data continuity | Selectors, cart lines, draft changes and recovery identity survive the transitions they promise. Nothing unrelated is removed or restored. |
| Commerce truth | Compare amounts for the same SKU, quantity, market, address and quote revision. A product estimate may differ from a later quote for an address, if the page says so. |
| Failure and recovery | A failure names the next step. Retries do not duplicate orders, payments or reservations. Success needs confirmation from the authority. |
| Merchant editing | Edit then revert is clean; a failed save keeps the edits; save and reload keeps the values; conflicts are shown; preview and published output agree on the saved revision. |
| Runtime cost | Measure production output, within the existing API, database, script, asset and render budgets. |

A resolved click, an existing DOM node or a CSS class is not proof of the state: a required action must reach a stated result. A missing target, a failed action or a missing region fails. An excluded viewport is not applicable, never passed. Screenshots add to checks of geometry, semantics and state and replace none of them. Static accessibility checks do not prove full accessibility.

Budget the screen for the user's task: count the theme's header, bottom navigation, safe areas and editor bars, at short heights as well as narrow widths. Long content may scroll; routine actions should not need it. Release sticky bars when they crowd out reading, and keep one scroll owner per pane. A fixed height that hides overflow is not a fix.

## Evidence

For a real fix: reproduce the failure on the old behaviour, verify the new one, check the other consumers, and look at the deployed page when runtime code changed. A theory from reading the source stays unverified.

Keep one record per run: scenario ids, expected and actual outcomes, environment, build and app versions, step screenshots, measurements, commands and exclusions. Mark each `passed`, `failed`, `not-run`, `blocked` or `not-applicable`. Report executed out of planned scenarios, the failing ones and the untested dimensions, apart from unit-test counts. One browser viewport is not a real device; a preview is not the published page. Never turn passing checks into a percentage of bugs removed.

Before you redesign a flow, use the [design decision process](../apps/admin-v2/DESIGN.md#design-decisions), then validate the result here.

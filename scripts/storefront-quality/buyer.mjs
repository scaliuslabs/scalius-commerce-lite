// One page used as a buyer uses it: every control pressed, typed into, swiped
// or reached by the keyboard, in the order a buyer would (choose, look at the
// photos, how many, answer the questions, put it in the cart, then the rest),
// once, twice fast, back again, and from different places of the scroll.
// press-page.mjs watches each use; press.mjs runs many pages side by side.
import { LIMITS } from "./limits.mjs";
import { installPress } from "./press-page.mjs";

/** What a buyer types, by what the field asks. */
const TYPED = [
  [/phone|tel/i, "01712345678"], [/mail/i, "rahima@example.com"], [/post|zip/i, "1205"], [/search|^q$/i, "saree"], [/date|needed/i, "14 April"], [/quantity|qty/i, "2"],
  [/address|street|line1/i, "House 9, Road 3, Dhanmondi"], [/.*/, "Rahima Begum"],
];
const RANK = { choice: 0, tab: 2, toggle: 4, select: 3, field: 5, opens: 6, button: 3, anchor: 7, submit: 8, link: 9 };
/** Where the control stands on the screen when it is pressed: a buyer rarely has it in the middle. */
const SHARES = [0.5, 0.3, 0.72];

export const installOn = (target) => target.addInitScript(installPress, LIMITS.press);
const keyOf = ({ at, kind, nth, name }) => ({ at, kind, nth, name });
const calm = (page, count = 3) => page.evaluate((frames) => new Promise((done) => { const step = () => (frames-- > 0 ? requestAnimationFrame(step) : done()); step(); }), count).catch(() => {});

/** The uses of one group of like controls: what a buyer compares, and the way back. */
function usesOf(rows, { deep }) {
  const free = rows.filter((row) => !row.disabled);
  if (free.length === 0) return [];
  const { kind, core } = free[0];
  const first = free.find((row) => row.chosen) ?? null;
  const others = free.filter((row) => row !== first);
  const one = others[0] ?? free[0];
  const use = (row, how, extra = {}) => ({ row, how, ...extra });
  switch (kind) {
    case "choice": {
      const open = others.filter((row) => row.availability === "available" || row.availability === null);
      const [next, last, out] = [open[0] ?? one, open.at(-1), others.find((row) => row.availability === "sold_out")];
      const steps = [next, ...(last && last !== next ? [last] : []), ...(out && (deep || core) ? [out] : [])].map((row) => use(row, "press"));
      return [...steps, ...(first && steps.length ? [use(first, "press", { back: true })] : []), ...(core || deep ? [use(next, "twice")] : [])];
    }
    case "tab": return [use(others.at(-1) ?? one, "press"), ...(first ? [use(first, "press")] : [])];
    case "toggle": return [use(one, "press"), use(one, "press"), ...(deep ? [use(one, "twice")] : [])];
    case "select": return [use(one, "select")];
    case "field": return [use(one, "type")];
    case "opens": return [use(one, "press"), use(one, "again"), ...(core || deep ? [use(one, "twice")] : [])];
    case "submit": return [use(one, "press"), ...(core ? [use(one, "twice")] : [])];
    case "button": return [use(one, "press"), ...(core ? [use(one, "twice"), ...(free.length > 1 ? [use(free.at(-1), "press")] : [])] : deep && free.length > 1 ? [use(free.at(-1), "press")] : [])];
    case "anchor": case "link": return [use(one, "press")];
    default: return [];
  }
}

/**
 * A buyer at a page. `usePage()` uses the whole of it, `follow(trail)` only what
 * led to a finding. `take(key, core)` says whether a group of controls still
 * needs a page in this run (the same header stands on every one); `until` is
 * when to stop. `found` holds the findings, each with the `trail` that leads
 * to it from a fresh page.
 */
export async function buyer(page, { touch, row = {}, deep = false, take = () => true, until = Date.now() + 60_000 }) {
  const found = [];
  const done = { uses: 0, left: [], spent: {} };
  const spend = async (name, work) => { const at = Date.now(); try { return await work(); } finally { done.spent[name] = (done.spent[name] ?? 0) + Date.now() - at; } };
  const home = page.url();
  const session = touch ? await page.context().newCDPSession(page) : null;
  /** Which way "onwards" is under a finger: to the left, in Arabic to the right. */
  const onwards = row.locale === "ar" ? 1 : -1;
  const add = (findings, trail, outcome) => {
    for (const finding of findings) {
      if (found.some((each) => each.rule === finding.rule && each.at === finding.at && each.why === finding.why)) continue;
      found.push({ ...finding, trail, t0: outcome?.t0 });
    }
  };
  const errors = [];
  const onError = (error) => errors.push(String(error.message ?? error).slice(0, 180));
  const onConsole = (message) => { if (message.type() === "error" && !/\[vite\]|WebSocket|favicon|net::ERR_(?:FAILED|ABORTED)|Failed to load resource/.test(message.text())) errors.push(message.text().slice(0, 180)); };
  page.on("pageerror", onError);
  page.on("console", onConsole);
  const heard = (step, trail, box) => { if (errors.length) add([{ rule: "script-error", at: step.key.at, what: step.key.name, message: errors.splice(0).join(" | ").slice(0, 300), t: null, box }], trail); };

  return { found, done, usePage, follow };

  /** Leads a fresh page to a finding again: the uses before it, then the last one between `watch.start` and `watch.stop`. */
  async function follow(trail, rule, watch) {
    await ready(page);
    await page.evaluate(() => window.__press.rest(600));
    for (const step of trail.slice(0, -1)) await act({ ...step, i: undefined });
    const last = trail.at(-1);
    await watch.start();
    const stood = await page.evaluate(() => window.__press.truth()).catch(() => null);
    const outcome = await act({ ...last, i: undefined });
    // Slow the first time only: its code comes with the press.
    if (rule === "slow-answer" && outcome?.answer && !outcome.leaving) {
      await watch.stop(outcome);
      if (outcome.dialog) { await page.keyboard.press("Escape"); await page.waitForTimeout(500); }
      outcome.second = (await act({ ...last, i: undefined }))?.answer ?? null;
    }
    if (outcome && /^(?:focus-astray|escape-ignored|page-scrolled)$/.test(rule) && outcome.dialog && !outcome.leaving) await checkDialog({ ...last, inner: rule !== "page-scrolled" }, outcome);
    if (rule === "forgotten" && outcome && stood) await checkBack(last, outcome, stood);
    await watch.stop(outcome);
    return outcome;
  }

  /** One use, from finding the control to what the buyer saw. */
  async function act(step, before = []) {
    const trail = [...before, step];
    const i = await page.evaluate((wanted) => window.__press.resolve(wanted), { key: step.key, i: step.i ?? -1 });
    if (i < 0) return null;
    const spot = await page.evaluate(([index, share]) => window.__press.place(index, share), [i, step.share]);
    if (!spot) return null;
    if (spot.runs) {
      add([{ rule: "control-moved", at: step.key.at, what: step.key.name, message: "It cannot be reached: the page grows under the buyer each time it comes near.", why: "runs", t: null, box: spot.box }], trail);
      return null;
    }
    if (spot.cover) {
      // Under a bar at the edge of the screen: a buyer scrolls on. In the middle of it: nobody reaches it.
      if (step.share !== 0.5) return act({ ...step, share: 0.5 }, before);
      add([{ rule: "control-covered", at: step.key.at, what: step.key.name, message: `"${spot.cover.what || spot.cover.at}" lies over it.`, why: spot.cover.at, t: null, box: spot.box }], trail);
      return null;
    }
    if (!touch && step.how !== "type") { await page.mouse.move(spot.x, spot.y); await calm(page, 8); }
    await page.evaluate(([index, point]) => window.__press.start(index, "press", point), [i, step.how === "press" ? [spot.x, spot.y] : null]);
    const press = async () => {
      if (touch) return page.touchscreen.tap(spot.x, spot.y);
      await page.mouse.down();
      await page.mouse.up();
    };
    if (step.how === "select") {
      const handle = await page.evaluateHandle((index) => window.__press.controls[index], i);
      const next = await handle.evaluate((el) => [...el.options].findIndex((option, index) => index !== el.selectedIndex && !option.disabled && !option.hidden && option.value !== ""));
      if (next < 0) { await page.evaluate(() => window.__press.drop()); return null; }
      await handle.asElement().selectOption({ index: next }).catch(() => {});
    } else if (step.how === "swipe") await swipe(spot, step.dx ?? -1);
    else {
      if (!touch && step.how === "type") await page.mouse.move(spot.x, spot.y);
      await press();
      if (step.how === "twice") { await page.waitForTimeout(70); await press(); }
      if (step.how === "type") await page.keyboard.type(step.text, { delay: 12 });
    }
    done.uses += 1;
    const outcome = await page.evaluate((asked) => window.__press.done(asked), { how: step.how }).catch(() => ({ leaving: true, findings: [] }));
    if (!outcome || outcome.leaving) {
      await page.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => {});
      return { ...outcome, leaving: true, i, trail, stood: spot.stood };
    }
    // A press that is on its way to another page answers with that page.
    const away = page.url().split("#")[0].split("?")[0] !== home.split("#")[0].split("?")[0];
    if (step.how === "twice") outcome.findings = outcome.findings.filter(({ rule }) => !["dead-press", "not-chosen", "slow-done"].includes(rule));
    if (step.how === "swipe") outcome.findings = outcome.findings.filter(({ rule }) => ["page-scrolled", "photo-blinks", "contradiction", "page-shifts", "late-shift"].includes(rule));
    add(outcome.findings, trail, outcome);
    if (step.how === "type") {
      // A field that opens a larger one hands the words on.
      const value = await page.evaluate((index) => { const el = window.__press.controls[index]; const now = document.activeElement; return now !== el && now?.matches("input,textarea") ? now.value : el?.value ?? null; }, i);
      const plain = (text) => (text ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
      if (value !== null && plain(value).length < Math.min(3, plain(step.text).length)) add([{ rule: "not-chosen", at: step.key.at, what: step.key.name, message: `Typed "${step.text}", the field holds "${value}".`, t: null, box: spot.box }], trail, outcome);
    }
    heard(step, trail, spot.box);
    return { ...outcome, away, i, trail, spot, stood: spot.stood };
  }

  async function swipe({ box, x, y }, way) {
    const reach = Math.min(box.w * 0.7, 240);
    await drag({ x: Math.max(x - (way * reach) / 2, 12), y }, way * reach, 8);
  }
  /** One finger from a point, `dx` and `dy` further. */
  async function drag({ x, y }, dx, dy) {
    const point = (step) => [{ x: x + (dx * step) / 8, y: y + (dy * step) / 8 }];
    await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: point(0) });
    for (let step = 1; step <= 8; step += 1) { await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: point(step) }); await page.waitForTimeout(12); }
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }

  /** What stands in front of the page: the focus goes in, stays in, Escape closes it and the focus comes back. */
  async function checkDialog(step, opened) {
    const dialog = await page.evaluate(() => window.__press.dialog());
    if (!dialog) return;
    const say = (rule, message, box = dialog.box) => add([{ rule, at: dialog.at, what: dialog.what || step.key.name, message, t: null, box }], opened.trail, opened);
    // Where the page stood when it was opened last: brought into sight again, its control may stand elsewhere on the screen.
    let stood = opened.y;
    const place = () => page.evaluate(() => ({ y: scrollY, high: document.documentElement.scrollHeight }));
    const { high } = await place();
    const elsewhere = (now, by) => {
      if (step.how === "press" && stood !== undefined && Math.abs(now - stood) > LIMITS.press.page) add([{ rule: "page-scrolled", at: dialog.at, what: dialog.what || step.key.name, message: `Closed ${by}, the page stands ${Math.round(Math.abs(now - stood))} px elsewhere.`, why: "closing", t: null, box: dialog.box }], opened.trail, opened);
    };
    /** Its own control has closed it: the page behind it, if it is the same, stands where it stood. */
    const reopen = async () => {
      const now = await place();
      if (Math.abs(now.high - high) < 40) elsewhere(now.y, "by its own control");
      const again = await act({ ...step, inner: true });
      if (!again || again.leaving || !again.dialog) return false;
      stood = again.y;
      return true;
    };
    // The second press of a pair may land inside it: then the buyer has moved the keyboard himself.
    if (dialog.modal && !dialog.inside && step.how !== "twice") say("focus-astray", "It opens, but the keyboard stays behind it.");
    // Its own controls, a few of each kind.
    if (!step.inner) {
      const { rows } = await page.evaluate(() => window.__press.collect());
      let left = deep ? 7 : 4;
      for (const group of Map.groupBy(rows.filter((each) => !["away", "other", "link"].includes(each.kind)), (each) => `${each.group}|${each.set}`).values()) {
        if (left <= 0 || Date.now() > until) break;
        const [use] = usesOf(group, { deep: false });
        if (!use || !take(`in|${dialog.at}|${group[0].group}`, false)) continue;
        left -= 1;
        if (!(await page.evaluate(() => window.__press.dialog())) && !await reopen()) return;
        const outcome = await act(stepOf(use, 0.5, true), [{ ...step, inner: true }]);
        if (outcome?.leaving || outcome?.away) return comeHome();
      }
      if (!(await page.evaluate(() => window.__press.dialog())) && !await reopen()) return;
    }
    let outside = false;
    if (dialog.modal) for (let press = 0; press < 5 && !outside; press += 1) {
      await page.keyboard.press(press === 0 ? "Shift+Tab" : "Tab");
      const focus = await page.evaluate(() => window.__press.focus());
      outside = Boolean(focus && !focus.inFront);
      if (outside) say("focus-astray", `Tab leaves it for "${focus.what}" behind it.`);
    }
    // Out of it by the keyboard, it may have closed itself: Escape is asked of a fresh one.
    if (outside) { await comeHome(true); stood = undefined; if (!await reopen()) return; }
    await page.keyboard.press("Escape");
    const closed = await page.waitForFunction(() => !window.__press.dialog(), null, { timeout: 900, polling: 50 }).then(() => true, () => false);
    if (!closed) { say("escape-ignored", "Escape leaves it open."); await comeHome(true); return; }
    // It comes back with the closing, which takes its time.
    const opener = await page.evaluate((key) => window.__press.find(key), step.key);
    await page.waitForFunction((i) => window.__press.focus(i)?.same, opener, { timeout: 700, polling: 50 }).catch(() => {});
    const focus = await page.evaluate((i) => window.__press.focus(i), opener);
    elsewhere((await place()).y, "with Escape");
    // Among photos that slide, the one seen last stands where the pressed one stood: that is its place now.
    const seenLast = Boolean(focus?.photo && focus.inView && focus.at === step.key.at);
    // Its words may have changed in the meantime ("Write a review", now "Sign in to review"): in its own place it is still what opened it.
    const renamed = opener < 0 && Boolean(focus?.inView) && focus.at === step.key.at;
    if (dialog.modal && !focus?.same && !seenLast && !renamed && step.how !== "twice") say("focus-astray", `Closed, the keyboard stands ${focus ? `on "${focus.what}"` : "nowhere"}, not on what opened it.`);
    // A press beside it closes it too, where there is a beside.
    const { width, height } = page.viewportSize();
    if (!dialog.modal || step.how !== "press" || step.inner || !take(`outside|${dialog.at}`, false) || !await reopen()) return;
    // Its size now: what it suggests may have come in the meantime, and the drawer that had room above it is higher.
    await calm(page, 30);
    const { x, y, w, h } = (await page.evaluate(() => window.__press.dialog()))?.box ?? dialog.box;
    const beside = [[x / 2, height / 2, x], [(x + w + width) / 2, height / 2, width - x - w], [width / 2, y / 2, y], [width / 2, (y + h + height) / 2, height - y - h]].filter(([, , room]) => room >= 32)[0];
    if (!beside) return comeHome(true);
    await (touch ? page.touchscreen.tap(beside[0], beside[1]) : page.mouse.click(beside[0], beside[1]));
    // A sheet that closes late has closed: how late is another rule's matter.
    if (!await page.waitForFunction(() => !window.__press.dialog(), null, { timeout: 3000, polling: 50 }).then(() => true, () => false)) {
      add([{ rule: "outside-ignored", at: dialog.at, what: dialog.what || step.key.name, message: "A press beside it leaves it open.", t: null, box: dialog.box, stills: [await still("after a press beside it")] }], []);
      await comeHome(true);
    }
  }

  function stepOf({ row: control, how, back }, share, inner = false) {
    const text = how === "type" ? control.combo ? "Dh" : TYPED.find(([pattern]) => pattern.test(`${control.name} ${control.set} ${control.type}`))[1] : undefined;
    return { key: keyOf(control), i: control.i, how, share, ...(text ? { text } : {}), ...(back ? { back } : {}), ...(inner ? { inner } : {}) };
  }

  /** Back on the page as it was: the browser's own way, or anew. */
  async function comeHome(anew = false) {
    if (anew || !(page.url().split("?")[0] === home.split("?")[0])) await page.goto(home, { waitUntil: "load", timeout: 60_000 }).catch(() => {});
    await ready(page);
  }

  /** The page as it stands now, for a finding no press can be filmed of. */
  async function still(label) {
    return { label, data: await page.screenshot({ type: "jpeg", quality: 60, animations: "disabled" }).then((data) => data.toString("base64"), () => null) };
  }

  async function usePage() {
    await ready(page);
    add(await page.evaluate(() => window.__press.rest(1100)), []);
    add([...await page.evaluate(([phone, kind]) => [...window.__press.nameless(), ...window.__press.flushRows(), ...window.__press.asItStands({ phone, page: kind }), ...window.__press.asSettled({ phone, page: kind }), ...(phone ? window.__press.smallFields() : []), ...window.__press.contradictions()], [touch, row.page ?? "page"])], []);
    const start = await page.evaluate(() => window.__press.truth());
    const { rows } = await page.evaluate(() => window.__press.collect());
    const groups = [...Map.groupBy(rows, (each) => `${each.group}|${each.set}|${each.core ? each.part : ""}`).values()]
      .filter(([first]) => !["away", "other"].includes(first.kind))
      .toSorted(([a], [b]) => Number(b.core) - Number(a.core) || ["main", "header", "footer"].indexOf(a.part) - ["main", "header", "footer"].indexOf(b.part) || (a.core ? RANK[a.kind] - RANK[b.kind] : 0) || a.y - b.y);
    if (row.page === "product" || row.page === "page") add(await page.evaluate(() => window.__press.buyInReach()), []);
    // Sent as it stands, with nothing filled in: what is missing is said, all of it.
    for (const control of rows.filter((each) => each.kind === "submit" && each.needs && !each.disabled && each.part === "main").slice(0, 2)) {
      if (!take(`empty|${control.at}`, false)) continue;
      const outcome = await act(stepOf({ row: control, how: "press" }, 0.5));
      if (outcome) await comeHome(true);
    }
    let turn = 0;
    let journey = row.page === "product" || row.page === "cart";
    const swipes = touch ? await page.evaluate(() => window.__press.swipes()) : [];
    for (const each of swipes) {
      if (!take(`swipe|${each.at}`, each.way === "photo")) continue;
      const step = { key: { at: each.at, kind: "swipe", nth: 0, name: each.what }, i: each.i, how: "swipe", share: 0.5, dx: onwards };
      const before = await page.evaluate((i) => window.__press.swipeState(i), each.i);
      const outcome = await act(step);
      if (!outcome || outcome.leaving || outcome.away) { await comeHome(); break; }
      const after = await page.evaluate((i) => window.__press.swipeState(i), each.i);
      if (each.way === "photo" ? before.photo === after.photo : before.left === after.left) add([{ rule: "swipe-ignored", at: each.at, what: each.what, message: each.way === "photo" ? "The photo stays the same." : "The row stays where it is.", t: null, box: outcome.spot?.box }], [step], outcome);
      if (each.way === "photo") {
        await act({ ...step, dx: -onwards });
        // Upright, a finger on the photo scrolls the page as anywhere else.
        const spot = await page.evaluate((i) => window.__press.place(i, 0.6), each.i);
        const from = await page.evaluate(() => scrollY);
        if (spot && !spot.runs) await drag({ x: spot.x, y: Math.min(spot.y + 100, 600) }, 0, -220);
        await calm(page, 12);
        if (spot && Math.abs(await page.evaluate(() => scrollY) - from) < 40) add([{ rule: "swipe-ignored", at: each.at, what: each.what, message: "An upright swipe on the photo does not scroll the page.", why: "upright", t: null, box: spot.box }], []);
      }
    }
    if (!touch) await spend("rest", async () => { await followPointer(); await letRest(); });
    for (const group of groups) {
      const [{ core, group: name, kind }] = group;
      if (Date.now() > until) { done.left.push([name, core]); continue; }
      // Before the product's own form is sent the buyer walks away and comes back: is it all still there?
      if (journey && (kind === "submit" || !core)) { journey = false; await spend("journey", checkJourney); }
      if (!take(name, core)) continue;
      for (const use of usesOf(group, { deep })) {
        if (Date.now() > until) break;
        const step = stepOf(use, SHARES[turn++ % SHARES.length]);
        if (use.how === "again") {
          // What a press opened in the page is closed by the next one; what stands in front was closed above.
          if (await page.evaluate((key) => { const el = window.__press.controls[window.__press.find(key)]; return el?.getAttribute("aria-expanded") === "true" || Boolean(el?.closest("details")?.open); }, step.key)) await act({ ...step, how: "press" }, [{ ...step, how: "press" }]);
          continue;
        }
        // A dialog that came after its press was over is not this control's.
        if (await page.evaluate(() => Boolean(window.__press?.dialog())).catch(() => true)) await comeHome(true);
        const before = kind === "link" || kind === "submit" ? await page.evaluate(() => window.__press.truth()).catch(() => null) : null;
        const outcome = await spend(use.how, () => act(step));
        if (!outcome) continue;
        if (outcome.leaving || outcome.away) {
          errors.length = 0;
          if (kind === "link" && before) await checkBack(step, outcome, before);
          await spend("home", comeHome);
          continue;
        }
        if (use.back) await checkUndone(step, outcome, start);
        if (outcome.chosen && kind === "choice" && row.photos === "each" && /^v\d+$/.test(use.row.value ?? "") && /color/.test(use.row.set)) await checkPhoto(step, outcome, use.row);
        if (use.row.combo) await pickFirst(step, outcome);
        if (outcome.dialog) await spend("dialog", () => checkDialog(step, outcome));
        if (await page.evaluate(() => Boolean(window.__press.dialog())).catch(() => true)) await comeHome(true);
      }
    }
    if (journey) await spend("journey", checkJourney);
    if (Date.now() < until && take(`calm|${row.page}`, false)) await spend("calm", askForCalm);
    if (take("keyboard", false) && Date.now() < until) await spend("walk", walk);
  }

  /** On a computer the strip of thumbnails and the photo follow the pointer: only when it means them. */
  async function followPointer() {
    const { width } = page.viewportSize();
    const strip = await page.evaluate(async () => { window.scrollTo({ top: 0, behavior: "instant" }); await new Promise((done) => setTimeout(done, 60)); return window.__press.thumbs(); });
    const say = (rule, thing, message) => add([{ rule, at: thing.at, what: thing.what, message, t: null, box: thing.box, stills: [] }], []);
    if (strip?.boxes.length > 1 && take(`strip|${strip.at}`, false)) {
      const middle = (box) => [box.x + box.w / 2, box.y + box.h / 2];
      const resting = page.evaluate(([i, ms]) => window.__press.watchStrip(i, ms), [strip.i, 1800]);
      await page.mouse.move(...middle(strip.boxes.at(-1)));
      const rested = await resting;
      if (rested.photos.length > 1) say("strip-misleads", strip, `The pointer rests on one thumbnail, the photo changes ${rested.photos.length} times.`);
      if (rested.went > strip.step + 1) say("strip-misleads", strip, `The strip runs ${rested.went} px under a resting pointer, a step is ${Math.round(strip.step)}.`);
      await page.mouse.move(width - 4, 4);
      await calm(page, 10);
      // On a busy machine a step may take so long that the pointer did rest: that was no passing, once more.
      let passed = null;
      for (let turn = 0; turn < 4 && !passed; turn += 1) {
        const passing = page.evaluate(([i, ms]) => window.__press.watchStrip(i, ms), [strip.i, 500]);
        let longest = 0;
        for (const box of [...strip.boxes.map(middle), [width - 4, 4]]) { const at = Date.now(); await page.mouse.move(...box); await page.waitForTimeout(12); longest = Math.max(longest, Date.now() - at); }
        const seen = await passing;
        if (longest < 100) passed = seen;
        else await calm(page, 10);
      }
      if (passed?.photos.length > 1) say("strip-misleads", strip, `The pointer passes over the strip, the photo changes ${passed.photos.length} times.`);
    }
    const photo = await page.evaluate(() => window.__press.rests().find((each) => each.way === "photo") ?? null);
    const box = photo && await page.evaluate((i) => window.__press.place(i, 0.5).then((spot) => spot?.box ?? null), photo.i);
    if (box && take(`zoom|${photo.at}`, false)) {
      const looking = page.evaluate(() => window.__press.zoomed(260));
      for (const share of [0.1, 0.5, 0.9]) await page.mouse.move(box.x + box.w * share, box.y + box.h / 2);
      await page.mouse.move(width - 4, 4);
      if (await looking) say("zoom-uninvited", { ...photo, box }, "The pointer only passes over the photo, the zoom opens.");
    }
  }

  /** The same presses with less motion asked for: nothing slides, grows or fades for long. */
  async function askForCalm() {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await comeHome(true);
    const { rows } = await page.evaluate(() => window.__press.collect());
    const some = [rows.find((each) => each.core && each.kind === "choice" && !each.chosen && !each.disabled), rows.find((each) => each.kind === "opens" && each.part === "header"), rows.find((each) => each.core && each.kind === "submit" && !each.disabled) ?? rows.find((each) => each.kind === "opens" && each.part === "main")].filter(Boolean);
    for (const control of some) {
      const i = await page.evaluate((wanted) => window.__press.resolve(wanted), { key: keyOf(control), i: control.i }).catch(() => -1);
      const spot = i < 0 ? null : await page.evaluate((index) => window.__press.place(index, 0.5), i).catch(() => null);
      if (!spot || spot.runs || spot.cover) continue;
      await (touch ? page.touchscreen.tap(spot.x, spot.y) : page.mouse.click(spot.x, spot.y));
      for (let look = 0; look < 5; look += 1) {
        const moving = await page.evaluate(() => window.__press.motion()).catch(() => []);
        add(moving.map((finding) => ({ ...finding, stills: [] })), []);
        await calm(page, 2);
      }
      if (await page.evaluate(() => Boolean(window.__press.dialog())).catch(() => true)) await comeHome(true);
    }
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await comeHome(true);
  }

  /** The pointer rests, as on the way to somewhere else: on the ends of a strip, a card, the photo, a menu's name. */
  async function letRest() {
    const { width } = page.viewportSize();
    for (const each of await page.evaluate(() => window.__press.rests())) {
      if (Date.now() > until || !take(`rest|${each.way}|${each.at}`, false)) continue;
      const step = { key: { at: each.at, kind: "swipe", nth: 0, name: each.what }, i: each.i, how: "rest", share: 0.5 };
      const say = (rule, message, box) => add([{ rule, at: each.at, what: each.what, message, t: null, box, stills: [] }], []);
      const spot = await page.evaluate((i) => window.__press.place(i, 0.5), each.i);
      if (!spot || spot.runs) continue;
      const away = async () => { await page.mouse.move(width - 4, 4); await calm(page, 2); };
      for (const [dx, dy] of each.points) {
        const [x, y] = [spot.box.x + dx, spot.box.y + dy];
        if (each.way === "strip") {
          const going = page.evaluate((i) => window.__press.runs(i, 900), each.i);
          await page.mouse.move(x, y);
          const ran = await going;
          await away();
          if (ran.page !== 0) say("page-scrolled", `The page moves ${Math.abs(ran.page)} px while the pointer rests at the end of the strip.`, spot.box);
          if (ran.went === 0) continue;
          const on = await page.evaluate((i) => window.__press.runs(i, 700), each.i);
          if (ran.step > LIMITS.press.restStep) say("rest-moves-badly", `The strip jumps ${ran.step} px from one picture to the next (at most ${LIMITS.press.restStep}).`, spot.box);
          if (on.last > LIMITS.press.restStop) say("rest-moves-badly", `The strip still moves ${on.last} ms after the pointer has left (at most ${LIMITS.press.restStop}).`, spot.box);
          await page.emulateMedia({ reducedMotion: "reduce" });
          const quiet = page.evaluate((i) => window.__press.runs(i, 600), each.i);
          await page.mouse.move(x, y);
          if ((await quiet).went !== 0) say("rest-moves-badly", "The strip moves by itself although the buyer asked for less motion.", spot.box);
          await away();
          await page.emulateMedia({ reducedMotion: "no-preference" });
        } else {
          await away();
          await page.evaluate((i) => window.__press.start(i, "rest"), each.i);
          await page.mouse.move(x, y, { steps: 3 });
          const outcome = await page.evaluate((asked) => window.__press.done(asked), { how: "rest" }).catch(() => null);
          if (outcome) add(outcome.findings.filter(({ rule }) => ["page-scrolled", "photo-blinks", "page-shifts", "late-shift"].includes(rule)), [step], outcome);
          if (each.way === "menu") {
            await away();
            await page.waitForTimeout(900);
            const opening = page.evaluate((i) => window.__press.menuTime(i, 1200, true), each.i);
            await page.mouse.move(x, y);
            const opened = await opening;
            if (opened !== null && opened < LIMITS.press.menuOpens - 60) say("menu-hasty", `The menu opens ${opened} ms after the pointer has come (${LIMITS.press.menuOpens}).`, spot.box);
            const closing = page.evaluate((i) => window.__press.menuTime(i, 1500, false), each.i);
            if (opened !== null) await page.mouse.move(width - 4, 700);
            const closed = await closing;
            if (opened !== null && (closed === null || Math.abs(closed - LIMITS.press.menuCloses) > 160)) say("menu-hasty", closed === null ? "The menu stays open after the pointer has left." : `The menu closes ${closed} ms after the pointer has left (${LIMITS.press.menuCloses}).`, spot.box);
            await page.mouse.move(x, y);
            await page.waitForTimeout(700);
            const out = await page.evaluate((i) => window.__press.broughtOut(i), each.i);
            if (out.links > 1 && !out.says) say("rest-only", `${out.links} links come out only while a pointer rests on "${each.what}".`, spot.box);
          }
          await away();
          await calm(page, 20);
        }
      }
    }
  }

  /** A field with a list of its own (a city): the first letters, then a place from the list, and one from the list that follows it in the same place (its thanas). */
  async function pickFirst(step, outcome, next = true) {
    const { rows } = await page.evaluate(() => window.__press.collect());
    const option = rows.find((each) => each.type === "option");
    if (!option) return;
    await act(stepOf({ row: option, how: "press" }, 0.5, true), [step]);
    const left = await page.evaluate(() => window.__press.collect().rows.filter((each) => each.type === "option").map((each) => each.name));
    if (left.length > 0 && next && !left.includes(option.name)) await pickFirst(step, outcome, false);
    else if (left.length > 0) add([{ rule: "not-chosen", at: step.key.at, what: step.key.name, message: `"${option.name}" is pressed, the list stays open.`, t: null, box: outcome.spot?.box }], outcome.trail, outcome);
  }

  /** The first choice again: the price and the choice are the first ones again. */
  async function checkUndone(step, outcome, start) {
    const now = await page.evaluate(() => window.__press.truth());
    const axis = Object.keys(start.chosen).find((name) => start.chosen[name] !== now.chosen[name] && start.chosen[name] === step.key.name);
    if (axis) add([{ rule: "not-chosen", at: step.key.at, what: step.key.name, message: `Back on "${start.chosen[axis]}", "${now.chosen[axis] || "nothing"}" shows as chosen.`, t: null, box: outcome.spot?.box }], outcome.trail, outcome);
  }

  /** Each choice has a photo of its own (the goods with `photos: each`): it is the one shown. */
  async function checkPhoto(step, outcome, control) {
    const { photo } = await page.evaluate(() => window.__press.truth());
    const wanted = control.value.slice(1);
    const shown = /-g\d+-(\d+)\./.exec(photo ?? "")?.[1];
    if (shown && shown !== wanted) add([{ rule: "contradiction", at: step.key.at, what: step.key.name, message: `"${step.key.name}" is chosen, the photo is that of choice ${shown}, not ${wanted}.`, why: "photo", t: null, box: outcome.spot?.box }], outcome.trail, outcome);
  }

  function differs(before, after) {
    const lost = Object.entries(before.chosen).filter(([name, value]) => value && after.chosen[name] !== value).map(([, value]) => value);
    if (lost.length) return `the choice "${lost.join(" / ")}"`;
    if (before.price && after.price !== before.price && JSON.stringify(before.fields) === JSON.stringify(after.fields)) return `the price "${before.price}" (now "${after.price}")`;
    if ((before.lines ?? 0) !== (after.lines ?? 0)) return `${before.lines} in the cart (now ${after.lines})`;
    return null;
  }
  /** After a link and the browser's back: the same choices, at the same place of the page. */
  async function checkBack(step, outcome, before) {
    await page.goBack({ waitUntil: "load", timeout: 20_000 }).catch(() => {});
    await ready(page);
    const truth = () => page.evaluate(() => window.__press.truth()).catch(() => null);
    let after = await truth();
    // Turned back in the middle of the way there, the page may still be on its way in.
    for (let turn = 0; turn < 20 && before.price && after && !after.price; turn += 1) { await page.waitForTimeout(100); after = await truth(); }
    if (!after || page.url().split("?")[0] !== home.split("?")[0]) return;
    const lost = differs(before, after);
    if (lost) add([{ rule: "forgotten", at: `back (${row.page ?? "page"})`, what: step.key.name, message: `After a link and back, ${lost} is gone.`, t: null }], outcome.trail);
    // The place on the page as the press left it, not as this judge found it.
    const stood = outcome.stood ?? before.y;
    if (Math.abs(after.y - stood) > 700 && after.y < 40) add([{ rule: "forgotten", at: `back (${row.page ?? "page"})`, what: step.key.name, why: "place", message: `After a link and back the page stands at its top, not ${Math.round(stood)} px down where the buyer was.`, t: null }], outcome.trail);
  }
  /** More of a list, a product of it, and back: the same goods at the same place. */
  async function backToGoods() {
    const { rows } = await page.evaluate(() => window.__press.collect());
    const more = rows.find((each) => each.part === "main" && each.kind !== "link" && /more|আরও|المزيد/i.test(each.name) && !/filter|read|ফিল্টার|পড়ুন/i.test(each.name));
    const step = more && stepOf({ row: more, how: "press" }, 0.6);
    if (step) { const outcome = await act(step); if (!outcome || outcome.leaving || outcome.away) return comeHome(true); }
    const last = await page.evaluate(() => window.__press.collect().rows.filter((each) => each.part === "main" && each.kind === "link" && /\/products\//.test(each.href ?? "")).at(-3)?.i ?? -1);
    const spot = last < 0 ? null : await page.evaluate((i) => window.__press.place(i, 0.5), last);
    if (!spot || spot.runs || spot.cover) return comeHome(true);
    const before = await page.evaluate(() => window.__press.truth());
    await (touch ? page.touchscreen.tap(spot.x, spot.y) : page.mouse.click(spot.x, spot.y));
    await page.waitForURL((url) => /\/products\//.test(url.pathname), { timeout: 12_000 }).catch(() => {});
    if (!/\/products\//.test(new URL(page.url()).pathname)) return comeHome(true);
    await page.goBack({ waitUntil: "load", timeout: 20_000 }).catch(() => {});
    await ready(page);
    await calm(page, 20);
    const after = await page.evaluate(() => window.__press.truth()).catch(() => null);
    const label = `back (${row.page})`;
    if (after && after.goods < before.goods) add([{ rule: "forgotten", at: label, what: "the list", why: "goods", message: `Back from a product ${after.goods} goods stand there, before it were ${before.goods}.`, t: null, stills: [await still("after back")] }], []);
    else if (after && Math.abs(after.y - before.y) > 120) add([{ rule: "forgotten", at: label, what: "the list", why: "place", message: `Back from a product the page stands at ${Math.round(after.y)} px, before it at ${Math.round(before.y)}.`, t: null, stills: [await still("after back")] }], []);
    await comeHome(true);
  }

  /** Reload, then away and back and forward and back: what was chosen (and, in the cart, typed) is still there. */
  async function checkJourney() {
    const before = await page.evaluate(() => window.__press.truth()).catch(() => null);
    if (!before) return;
    const place = `(${row.page})`;
    const first = await still("before");
    const tell = async (way, after) => {
      const lost = after ? differs(before, after) : null;
      if (lost) add([{ rule: "forgotten", at: `${way} ${place}`, what: way, message: `After ${way}, ${lost} is gone.`, t: null, stills: [first, await still(`after ${way}`)] }], []);
      const typed = row.page === "cart" && after ? Object.entries(before.fields).filter(([name, value]) => typeof value === "string" && value.length > 3 && !after.fields[name]) : [];
      if (typed.length) add([{ rule: "forgotten", at: `${way} ${place}, fields`, what: typed.map(([name]) => name).join(", "), message: `After ${way}, what was typed is gone: ${typed.map(([name]) => name).slice(0, 4).join(", ")}.`, t: null, stills: [first, await still(`after ${way}`)] }], []);
    };
    await page.reload({ waitUntil: "load", timeout: 30_000 }).catch(() => {});
    await ready(page);
    await tell("a reload", await page.evaluate(() => window.__press.truth()).catch(() => null));
    if (!(await page.goto(new URL("/returns", home).href, { waitUntil: "load", timeout: 30_000, referer: home }).catch(() => null))) return;
    await page.goBack({ waitUntil: "load", timeout: 20_000 }).catch(() => {});
    await ready(page);
    await tell("going away and back", await page.evaluate(() => window.__press.truth()).catch(() => null));
    if (deep) {
      await page.goForward({ waitUntil: "load", timeout: 20_000 }).catch(() => {});
      await page.goBack({ waitUntil: "load", timeout: 20_000 }).catch(() => {});
      await ready(page);
      await tell("forward and back again", await page.evaluate(() => window.__press.truth()).catch(() => null));
    }
    await comeHome();
    errors.length = 0;
  }

  /** The keyboard's way through the page: each stop in sight and under no bar. */
  async function walk() {
    await page.evaluate(() => { document.activeElement?.blur?.(); window.scrollTo({ top: 0, behavior: "instant" }); });
    for (let press = 0; press < (deep ? 70 : 40); press += 1) {
      await page.keyboard.press("Tab");
      if (press % 2 === 0) await calm(page, 2);
      let focus = await page.evaluate(() => window.__press.focus()).catch(() => null);
      // On its way into sight: once more when it has arrived.
      if (focus && !focus.tiny && (!focus.inView || focus.cover)) { await calm(page, 24); focus = await page.evaluate(() => window.__press.focus()).catch(() => null); }
      if (!focus) { if (press > 2) break; continue; }
      if (focus.tiny) continue;
      if (!focus.inView) add([{ rule: "focus-astray", at: focus.at, what: focus.what, message: "The keyboard stands on it out of sight.", t: null, box: focus.box, stills: [await still(`Tab ${press + 1}`)] }], []);
      else if (focus.cover) add([{ rule: "focus-astray", at: focus.at, what: focus.what, message: `The keyboard stands on it under "${focus.cover}".`, t: null, box: focus.box, stills: [await still(`Tab ${press + 1}`)] }], []);
    }
  }
}

/** Loaded, its scripts at work, its letters there. */
async function ready(page) {
  await page.waitForLoadState("load", { timeout: 30_000 }).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 2500 }).catch(() => {});
  await page.waitForFunction(() => window.__press && document.body, null, { timeout: 10_000 });
  await page.evaluate(() => document.fonts.ready.then(() => true)).catch(() => {});
}

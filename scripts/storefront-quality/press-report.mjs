// What `--press` hands over: findings by cause, the costliest for a buyer
// first, each with the settings that show it and a film strip: three to five
// pictures of the press side by side, the control marked.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPORT_STYLE, esc } from "../quality-shared/report-kit.mjs";
import { whatShows } from "./pairs-report.mjs";
import { PRESS_RULES, waitsForRedesign } from "./press-page.mjs";

/** Findings of one rule on one piece of code, made by one other piece, are one cause. */
export function groupCauses(results) {
  const causes = new Map();
  for (const result of results) for (const finding of result.findings) {
    const key = `${finding.rule}|${finding.at}|${["page-shifts", "contradiction", "forgotten"].includes(finding.rule) ? finding.why ?? "" : ""}`;
    const cause = causes.get(key) ?? { rule: finding.rule, at: finding.at, why: finding.why ?? null, ids: [], examples: [], seen: null };
    if (!cause.ids.includes(result.id)) cause.ids.push(result.id);
    cause.examples.push({ id: result.id, what: finding.what, message: finding.message, trail: finding.trail, stills: finding.stills, t: finding.t, box: finding.box });
    causes.set(key, cause);
  }
  const order = Object.keys(PRESS_RULES);
  for (const cause of causes.values()) {
    cause.shows = whatShows(cause, results);
    // The plainest example first: the shortest way to it.
    cause.examples = cause.examples.toSorted((a, b) => a.trail.length - b.trail.length).slice(0, 4);
  }
  return [...causes.values()].toSorted((a, b) => order.indexOf(a.rule) - order.indexOf(b.rule) || b.ids.length - a.ids.length);
}

/** Draws the strips; also looks whether a photo said to blink was ever blank on film (`cause.blank`). */
export async function makeFilms(page, out, causes) {
  await page.setViewportSize({ width: 2200, height: 700 });
  for (const [index, cause] of causes.entries()) for (const [nth, example] of cause.examples.entries()) {
    const frames = example.frames ?? example.stills?.filter((still) => still.data).map((still) => ({ ...still, box: cause.rule === "focus-astray" ? example.box : null }));
    delete example.frames;
    delete example.stills;
    if (!frames?.length) continue;
    await page.setContent(`<style>body{margin:0;padding:10px;background:#fff;font:600 15px system-ui}main{display:inline-flex;gap:10px;align-items:start}figure{margin:0;border:1px solid #999}div{position:relative}img{display:block;height:560px}i{position:absolute;border:3px solid #f0f;border-radius:4px;box-sizing:border-box}figcaption{padding:4px 8px}</style><main>${frames.map((frame) => `<figure><figcaption>${esc(frame.label)}</figcaption><div><img src="data:image/jpeg;base64,${frame.data}"></div></figure>`).join("")}</main>`);
    await page.evaluate(async ({ boxes, wide }) => {
      const images = [...document.images];
      await Promise.all(images.map((image) => image.decode().catch(() => {})));
      images.forEach((image, at) => {
        const box = boxes[at];
        if (!box) return;
        // A picture of the screen, whatever its size: the browser may have drawn it smaller.
        const scale = image.clientWidth / (wide || image.naturalWidth);
        const mark = document.createElement("i");
        mark.style.cssText = `left:${box.x * scale - 4}px;top:${box.y * scale - 4}px;width:${box.w * scale + 8}px;height:${box.h * scale + 8}px`;
        image.parentElement.append(mark);
      });
    }, { boxes: frames.map((frame) => frame.box), wide: example.wide ?? null });
    if (cause.rule === "photo-blinks" && example.photo) cause.blank = cause.blank === true || await page.evaluate(({ photo }) => {
      // Blank: the photo's place holds almost no colours in a picture between two that hold many.
      const spread = [...document.images].map((image) => {
        const canvas = new OffscreenCanvas(24, 24).getContext("2d", { willReadFrequently: true });
        canvas.drawImage(image, photo.x - photo.w / 4, photo.y - photo.h / 4, photo.w / 2, photo.h / 2, 0, 0, 24, 24);
        const { data } = canvas.getImageData(0, 0, 24, 24);
        let [low, high] = [765, 0];
        for (let at = 0; at < data.length; at += 4) { const sum = data[at] + data[at + 1] + data[at + 2]; low = Math.min(low, sum); high = Math.max(high, sum); }
        return high - low;
      });
      return spread.slice(1, -1).some((each) => each < 14) && spread[0] > 30 && spread.at(-1) > 30;
    }, { photo: example.photo });
    example.film = `films/${String(index + 1).padStart(3, "0")}-${cause.rule}${nth ? `-${nth + 1}` : ""}.jpg`;
    await page.locator("main").screenshot({ path: join(out, example.film), type: "jpeg", quality: 72 });
  }
  await page.close();
}

const howOf = (trail) => trail.map(({ key, how }) => `${how === "press" ? "press" : how === "twice" ? "press twice" : how} "${key?.name || key?.at}"`).join(", then ");

export function writePressReport(out, report) {
  writeFileSync(join(out, "pressed.json"), `${JSON.stringify(report, null, 1)}\n`);
  const byRule = Object.groupBy(report.causes, (cause) => cause.rule);
  const lines = (cause) => [
    `${cause.at}${cause.why ? `  <- ${cause.why}` : ""}${waitsForRedesign(cause) ? "  (waits for the redesign)" : ""}`,
    `    ${cause.ids.length} page(s), e.g. ${cause.ids.slice(0, 4).join(" ")}; shows with ${cause.shows.join(", ") || "no one setting"}`,
    ...cause.examples.slice(0, 3).map((example) => `    - ${example.id}: ${howOf(example.trail) || example.what}: ${example.message}${example.film ? ` [${example.film}]` : ""}`),
  ].join("\n");
  writeFileSync(join(out, "pressed.txt"), `${report.pages} pages, ${report.uses} uses, ${report.causes.length} causes, seed ${report.seed}, ${report.seconds}s\n\n${Object.entries(byRule).map(([rule, causes]) => `== ${rule}: ${PRESS_RULES[rule]}\n${causes.map(lines).join("\n")}`).join("\n\n")}\n\n${report.once.length ? `Seen once and not again:\n${report.once.map((cause) => `  ${cause.rule} ${cause.at} (${cause.ids[0]}): ${cause.examples[0].message}`).join("\n")}\n` : ""}${report.never.length ? `\nNever used, for want of time:\n${report.never.map((key) => `  ${key}`).join("\n")}\n` : ""}`);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>The shop, used</title><style>${REPORT_STYLE}
.cause{background:var(--card);border:1px solid var(--line);border-radius:8px;margin:10px 0;padding:12px}.cause img{max-width:100%;max-height:420px;display:block;margin-top:8px;border:1px solid var(--line)}.n{color:var(--muted);font-weight:400}</style></head><body><main>
<h1>The shop, used like a buyer</h1><p class="sub"><span>${report.pages} pages</span><span>${report.uses} uses</span><span>${report.causes.length} causes</span><span>${report.seconds} s</span></p>
${Object.entries(byRule).map(([rule, causes]) => `<h2>${esc(PRESS_RULES[rule])} <span class="n">${esc(rule)}, ${causes.length}</span></h2>${causes.map((cause) => `<div class="cause"><code>${esc(cause.at)}</code>${cause.why ? ` by <code>${esc(cause.why)}</code>` : ""} <span class="n">${cause.ids.length} page(s)${waitsForRedesign(cause) ? ", waits for the redesign" : ""}; ${esc(cause.shows.join(", ") || "no one setting")}</span>${cause.examples.slice(0, 3).map((example) => `<p>${esc(howOf(example.trail) || example.what)}: ${esc(example.message)} <span class="n">${esc(example.id)}</span></p>${example.film ? `<img src="${esc(example.film)}" alt="">` : ""}`).join("")}</div>`).join("")}`).join("\n")}
</main></body></html>`;
  const file = join(out, "pressed.html");
  writeFileSync(file, html);
  return file;
}

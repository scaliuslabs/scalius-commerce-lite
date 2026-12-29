// The combinations run's report: findings by rule and by the code they come
// from, each with the settings that show it, and contact sheets a person
// judges in a minute.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPORT_STYLE, esc } from "../quality-shared/report-kit.mjs";
import { DESIGN_RULES } from "./design-rules.mjs";

/** Findings of one rule on one piece of code are one cause. */
export function groupFindings(results) {
  const groups = new Map();
  for (const result of results) for (const finding of result.findings) {
    const key = `${finding.rule}|${finding.at}`;
    const group = groups.get(key) ?? { rule: finding.rule, at: finding.at, count: 0, ids: [], examples: [], crops: [] };
    group.count += 1;
    if (!group.ids.includes(result.id)) group.ids.push(result.id);
    if (group.examples.length < 4 && !group.examples.some((example) => example.message === finding.message)) group.examples.push({ id: result.id, message: finding.message });
    if (finding.crop) group.crops.push(finding.crop);
    groups.set(key, group);
  }
  for (const group of groups.values()) group.shows = group.rule === "silent-setting" ? [] : whatShows(group, results);
  return [...groups.values()].sort((a, b) => Object.keys(DESIGN_RULES).indexOf(a.rule) - Object.keys(DESIGN_RULES).indexOf(b.rule) || b.ids.length - a.ids.length);
}

/** The settings every failing page has and most pages have not: the combination to look at. */
export function whatShows(group, results) {
  const ids = new Set(group.ids);
  const failing = results.filter((result) => ids.has(result.id)).map((result) => result.row);
  const all = results.map((result) => result.row);
  const shared = [];
  for (const name of Object.keys(failing[0])) {
    const levels = new Set(failing.map((row) => row[name]));
    if (name === "width") {
      const widths = [...levels].map(Number).sort((a, b) => a - b);
      if (widths.at(-1) - widths[0] < 1000) shared.push([0.5, widths.length > 1 ? `width ${widths[0]} to ${widths.at(-1)}` : `width ${widths[0]}`]);
      continue;
    }
    if (levels.size !== 1) continue;
    const level = failing[0][name];
    const share = all.filter((row) => row[name] === level).length / all.length;
    if (share < 0.75 && (failing.length > 2 || ["page", "look", "state", "locale"].includes(name))) shared.push([share, `${name}=${level}`]);
  }
  return shared.sort((a, b) => a[0] - b[0]).slice(0, 6).map(([, text]) => text);
}

/** The pages as they were judged, by kind of page and look, many on one picture, the ones with findings marked. */
export async function writeContactSheets(browser, out, results, groups) {
  const kinds = Object.entries(Object.groupBy(results.filter((result) => result.shot), (result) => `${result.row.page}-${result.row.look}-${Number(result.row.width) < 768 ? "phone" : "wide"}`));
  const page = await browser.newPage({ viewport: { width: 1800, height: 300 } });
  const sheets = [];
  const picture = (file) => `data:image/jpeg;base64,${readFileSync(join(out, file)).toString("base64")}`;
  // The causes first: each with the place it shows, outlined.
  const causes = groups.filter((group) => group.crops.length > 0);
  for (let at = 0; at < causes.length; at += 24) {
    await page.setContent(`<style>body{margin:0;padding:12px;background:#fff;font:12px/1.35 system-ui}main{columns:6;column-gap:10px}figure{margin:0 0 10px;break-inside:avoid;border:1px solid #bbb}img{display:block;max-width:100%;margin:auto}figcaption{padding:4px 6px;overflow-wrap:anywhere}b{color:#b11}</style><main>${causes.slice(at, at + 24).map((group) => `<figure><img src="${picture(group.crops[0])}"><figcaption><b>${esc(group.rule)}</b> ${group.ids.length} pages, ${esc(group.at)}<br>${esc(group.examples[0].message)}<br><i>${esc(group.shows.join(", "))}</i></figcaption></figure>`).join("")}</main>`, { waitUntil: "load" });
    const file = `sheets/causes-${String(at / 24 + 1).padStart(2, "0")}.jpg`;
    await page.screenshot({ path: join(out, file), type: "jpeg", quality: 74, fullPage: true });
    sheets.push(file);
  }
  for (const [kind, own] of kinds.sort()) {
    const phone = kind.endsWith("phone");
    const size = phone ? 20 : 12;
    for (let at = 0; at < own.length; at += size) {
      const tiles = own.slice(at, at + size).map((result) => {
        const { row } = result;
        return `<figure class="${result.findings.length ? "bad" : ""}"><img src="${picture(result.shot)}"><figcaption>${esc(result.id.split("-")[2])} · ${esc(row.width)} ${esc(row.locale)} ${esc(row.scheme)} ${esc(row.state)}<br>${esc(row.colours)} · ${esc(row["token.typography"])} ${esc(row["token.density"])} · ${esc(row.product ?? row.results ?? row.home ?? row.cart ?? "")}${result.findings.length ? `<br><b>${esc([...new Set(result.findings.map((finding) => finding.rule))].join(", "))}</b>` : ""}</figcaption></figure>`;
      });
      await page.setContent(`<style>body{margin:0;padding:12px;background:#fff;font:12px/1.35 system-ui}main{display:grid;grid-template-columns:repeat(${phone ? 10 : 4},1fr);gap:10px}figure{margin:0;border:2px solid #ccc}figure.bad{border-color:#d11}img{display:block;width:100%}figcaption{padding:3px 5px}b{color:#b11}</style><main>${tiles.join("")}</main>`, { waitUntil: "load" });
      const file = `sheets/${kind}-${Math.floor(at / size) + 1}.jpg`;
      await page.screenshot({ path: join(out, file), type: "jpeg", quality: 74, fullPage: true });
      sheets.push(file);
    }
  }
  await page.close();
  return sheets;
}

export function writePairsReport(out, report, sheets) {
  const byRule = Object.groupBy(report.groups, (group) => group.rule);
  const line = (group) => `${group.at}\n    ${group.ids.length} page(s); shows with ${group.shows.join(", ") || "no one setting"}\n${group.examples.map((example) => `    - ${example.id}: ${example.message}`).join("\n")}${group.crops.length ? `\n    ${group.crops.join(" ")}` : ""}`;
  const text = `${report.rows} pages of ${report.allRows}, seed ${report.seed}, ${report.seconds}s\n\n${Object.entries(byRule).map(([rule, groups]) => `== ${rule}: ${DESIGN_RULES[rule]?.says ?? ""}\n${groups.map(line).join("\n")}`).join("\n\n")}\n`;
  writeFileSync(join(out, "findings.txt"), text);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Storefront combinations</title><style>${REPORT_STYLE}
.cause{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:12px;background:var(--card);border:1px solid var(--line);border-radius:8px;margin:10px 0;padding:12px}.cause img{max-height:220px;max-width:420px;border:1px solid var(--line)}.cause ul{margin:6px 0;padding-left:18px}</style></head><body><main>
<h1>Setting combinations</h1><p class="sub"><span>${report.rows} of ${report.allRows} pages</span><span>${report.covered === null ? "a selection" : `${Math.round((100 * report.covered) / report.pairs)}% of ${report.pairs} pairs`}</span><span>seed ${report.seed}</span><span>${report.seconds} s</span></p>
<h2>Contact sheets</h2><p>${sheets.map((file) => `<a href="${esc(file)}">${esc(file.slice(7, -4))}</a>`).join(" · ")}</p>
${Object.entries(byRule).map(([rule, groups]) => `<h2>${esc(DESIGN_RULES[rule]?.says ?? rule)} <span class="n">${esc(rule)}, ${groups.length}</span></h2>${groups.map((group) => `<div class="cause"><div><code>${esc(group.at)}</code> <span class="count">${group.ids.length} pages</span><br>Shows with: ${esc(group.shows.join(", ") || "no one setting")}<ul>${group.examples.map((example) => `<li><a href="shots/${esc(example.id)}.jpg">${esc(example.id)}</a> ${esc(example.message)}</li>`).join("")}</ul></div><div>${group.crops.map((crop) => `<a href="${esc(crop)}"><img loading="lazy" src="${esc(crop)}" alt=""></a>`).join("")}</div></div>`).join("")}`).join("")}
</main></body></html>`;
  const file = join(out, "pairs.html");
  writeFileSync(file, html);
  return file;
}

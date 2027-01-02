// What a PDF printed by Chromium says, page by page and line by line, as the eye reads it. It reads only what
// Chromium writes (Skia's PDF: deflated streams, ToUnicode maps, ActualText for shaped scripts such as Bangla), so the
// print check (scripts/papers.browser.mjs) needs no PDF library.
import { inflateSync } from "node:zlib";

/** Two runs belong to one line when their baselines are this close (points). */
const SAME_LINE = 2.5;
const number = (text) => Number.parseFloat(text);
const multiply = (a, b) => [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];
const utf16 = (hex) => Buffer.from(hex, "hex").swap16().toString("utf16le");

function readObjects(pdf) {
  const objects = new Map();
  const raw = pdf.toString("latin1");
  for (const match of raw.matchAll(/(?:^|\n)(\d+) 0 obj\n/gu)) {
    const from = match.index + match[0].length;
    const stream = raw.indexOf("stream\n", from);
    const end = raw.indexOf("endobj", from);
    if (stream < 0 || stream > end) { objects.set(Number(match[1]), { dict: raw.slice(from, end) }); continue; }
    const dict = raw.slice(from, stream);
    const length = Number(/\/Length (\d+)/u.exec(dict)[1]);
    const bytes = pdf.subarray(stream + 7, stream + 7 + length);
    objects.set(Number(match[1]), { dict, text: () => (dict.includes("/FlateDecode") ? inflateSync(bytes) : bytes).toString("latin1") });
  }
  return objects;
}

/** A font's codes as text: their width in hex digits and the map its `ToUnicode` gives. */
function readFont(objects, dict) {
  const map = new Map();
  const ref = /\/ToUnicode (\d+) 0 R/u.exec(dict);
  if (!ref) return { digits: 2, map };
  const cmap = objects.get(Number(ref[1])).text();
  for (const [, block] of cmap.matchAll(/beginbfchar\n(.*?)endbfchar/gsu)) for (const [, code, to] of block.matchAll(/<([0-9A-F]+)> <([0-9A-F]+)>/gu)) map.set(Number.parseInt(code, 16), utf16(to));
  for (const [, block] of cmap.matchAll(/beginbfrange\n(.*?)endbfrange/gsu)) {
    for (const [, from, to, first] of block.matchAll(/<([0-9A-F]+)> <([0-9A-F]+)> <([0-9A-F]+)>/gu)) {
      for (let code = Number.parseInt(from, 16); code <= Number.parseInt(to, 16); code += 1) map.set(code, String.fromCharCode(Number.parseInt(first, 16) + code - Number.parseInt(from, 16)));
    }
  }
  return { digits: /<([0-9A-F]+)> <[0-9A-F]+>\nendcodespacerange/u.exec(cmap)[1].length, map };
}

const TOKEN = /<<.*?>>|<[0-9A-Fa-f]*>|\((?:\\.|[^\\)])*\)|\[|\]|\/[^\s<>[\]()/]+|[-+.\d]+|[A-Za-z'"*]+[01]?\*?/gsu;

/** The runs of one page's content: their text and where each starts, in points from the top left. */
function readRuns(content, fonts, height) {
  const runs = [];
  const stack = [];
  let matrix = [1, 0, 0, 1, 0, 0];
  let line = [1, 0, 0, 1, 0, 0];
  let font = null;
  let spoken = null;
  let args = [];
  const show = (strings) => {
    if (spoken) { if (spoken.done) return; spoken.done = true; }
    const text = spoken ? spoken.text : strings.map((hex) => (hex.match(new RegExp(`.{${font.digits}}`, "gu")) ?? []).map((code) => font.map.get(Number.parseInt(code, 16)) ?? "").join("")).join("");
    const at = multiply(line, matrix);
    if (text) runs.push({ text, x: at[4], y: height - at[5] });
  };
  for (const [token] of content.matchAll(TOKEN)) {
    if (/^[-+.\d<([\]/]/u.test(token)) { args.push(token); continue; }
    const numbers = () => args.filter((arg) => /^[-+.\d]/u.test(arg)).map(number);
    if (token === "q") stack.push(matrix);
    else if (token === "Q") matrix = stack.pop() ?? matrix;
    else if (token === "cm") matrix = multiply(numbers(), matrix);
    else if (token === "BT") line = [1, 0, 0, 1, 0, 0];
    else if (token === "Tf") font = fonts.get(args.find((arg) => arg.startsWith("/")).slice(1));
    else if (token === "Tm") line = numbers();
    else if (token === "Td") { const [x, y] = numbers(); line = multiply([1, 0, 0, 1, x, y], line); }
    else if (token === "BDC") spoken = { text: utf16(/\/ActualText <FEFF([0-9A-F]*)>/u.exec(args.join(" "))?.[1] ?? ""), done: false };
    else if (token === "EMC") spoken = null;
    else if (token === "Tj" || token === "TJ") show(args.filter((arg) => /^<[0-9A-Fa-f]*>$/u.test(arg)).map((arg) => arg.slice(1, -1)));
    args = [];
  }
  return runs;
}

/** Every page of the PDF: its size in millimetres and its lines from the top, spaces left out. */
export function pdfPages(pdf) {
  const objects = readObjects(pdf);
  const pages = [];
  const visit = (id) => {
    const { dict } = objects.get(id);
    const kids = /\/Kids \[([^\]]*)\]/u.exec(dict);
    if (kids) { for (const [, kid] of kids[1].matchAll(/(\d+) 0 R/gu)) visit(Number(kid)); return; }
    const [, , width, height] = /\/MediaBox \[([^\]]+)\]/u.exec(dict)[1].trim().split(/\s+/u).map(number);
    const resources = /\/Resources (\d+) 0 R/u.exec(dict);
    const named = resources ? objects.get(Number(resources[1])).dict : dict;
    const fonts = new Map([.../\/Font <<(.*?)>>/su.exec(named)?.[1].matchAll(/\/(\S+) (\d+) 0 R/gu) ?? []].map(([, name, ref]) => [name, readFont(objects, objects.get(Number(ref)).dict)]));
    const lines = [];
    for (const run of readRuns(objects.get(Number(/\/Contents (\d+) 0 R/u.exec(dict)[1])).text(), fonts, height).sort((a, b) => a.y - b.y)) {
      const last = lines.at(-1);
      if (last && run.y - last.y < SAME_LINE) last.runs.push(run);
      else lines.push({ y: run.y, runs: [run] });
    }
    const mm = (points) => Math.round(points / 72 * 25.4);
    pages.push({ width: mm(width), height: mm(height), lines: lines.map(({ runs }) => bare(runs.sort((a, b) => a.x - b.x).map((run) => run.text).join(""))) });
  };
  visit(Number(/\/Pages (\d+) 0 R/u.exec([...objects.values()].find(({ dict }) => dict.includes("/Type /Catalog")).dict)[1]));
  return pages;
}

/** Words as the check compares them: without spaces and marks the eye does not see, letters in one spelling. */
export const bare = (text) => text.normalize("NFC").replace(/[\s\u00a0\u200b-\u200d\u2060]+/gu, "");

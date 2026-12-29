// Contrast as the buyer sees it: the page is photographed with its words and
// icons hidden, and each is compared with the pixels that really lie behind
// it, whatever drew them (a photo, a gradient, a tint over a tint).
import { decodePng } from "../quality-shared/png.mjs";

const HIDE = `*,*::before,*::after,*::placeholder{color:transparent!important;-webkit-text-fill-color:transparent!important;text-shadow:none!important;text-decoration-color:transparent!important;caret-color:transparent!important;transition:none!important}svg{visibility:hidden!important}`;

const luminance = (r, g, b) => {
  const line = (channel) => { const c = channel / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * line(r) + 0.7152 * line(g) + 0.0722 * line(b);
};
const ratio = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

/** The share of the ground a text may miss its contrast on before it is hard to read (a photo's bright speck is not). */
const WORST_SHARE = 0.1;

export async function contrastFindings(page, measured) {
  const items = [...measured.texts, ...measured.icons];
  if (items.length === 0) return [];
  // The page's own rules keep a colour transition out of the picture too.
  const style = await page.addStyleTag({ content: HIDE });
  const shot = decodePng(await page.screenshot({ animations: "disabled", caret: "hide" }));
  await style.evaluate((node) => node.remove());
  const scale = measured.dpr;
  const findings = [];
  for (const item of items) {
    const { x, y, w, h } = item.rect;
    const [left, top, right, bottom] = [Math.max(0, Math.round(x * scale)), Math.max(0, Math.round(y * scale)), Math.min(shot.width - 1, Math.round((x + w) * scale)), Math.min(shot.height - 1, Math.round((y + h) * scale))];
    const values = [];
    const [stepX, stepY] = [Math.max(1, Math.floor((right - left) / 40)), Math.max(1, Math.floor((bottom - top) / 10))];
    for (let py = top; py <= bottom; py += stepY) for (let px = left; px <= right; px += stepX) {
      const at = (py * shot.width + px) * shot.channels;
      const [r, g, b] = [shot.data[at], shot.data[at + 1], shot.data[at + 2]];
      const [cr, cg, cb, alpha] = item.color;
      const blend = (over, under) => over * alpha + under * (1 - alpha);
      values.push(ratio(luminance(blend(cr, r), blend(cg, g), blend(cb, b)), luminance(r, g, b)));
    }
    values.sort((a, b) => a - b);
    const worst = values[Math.floor(values.length * WORST_SHARE)] ?? 21;
    if (worst < item.need - 0.08) findings.push({ rule: "contrast", at: item.at, what: item.what, message: `${Math.round(worst * 100) / 100}:1 against what lies behind it (needs ${item.need}:1).`, box: { x, y: y + measured.scrollY, w, h } });
  }
  return findings;
}

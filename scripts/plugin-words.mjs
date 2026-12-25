// Which of the store's own words around a section's heading each of an app's
// section designs draws (`skins[].draws`): the build finds out by rendering
// the design with a marker in every word and looking for it. Nobody declares
// it, so nobody can declare it wrongly. A word a design draws only under one
// of its settings counts: every choice of its settings is tried, one at a time.
import { smokeSettings } from "./plugin-build.mjs";

const MARK = { heading: "zqheading", eyebrow: "zqeyebrow", text: "zqtext", cta: "zqcta" };
const marked = (key) => (key === "cta" ? { label: MARK.cta, href: "/zq" } : MARK[key]);

/** The design's sample settings, then the same with each choice made otherwise. */
function settingsTried(contract, settings) {
  const sample = smokeSettings(contract, settings);
  const others = (setting) => setting.type === "boolean" ? [!sample[setting.key]]
    : setting.type === "select" ? setting.options.map((option) => option.value ?? option).filter((value) => value !== sample[setting.key]) : [];
  return [sample, ...settings.flatMap((setting) => others(setting).map((value) => ({ ...sample, [setting.key]: value })))];
}

/** The section as a store hands it to the design, a marker in every word. */
function dataWithWords(contract, target, words) {
  const data = structuredClone(contract.fixtureSkinData(target));
  const own = Object.fromEntries(words.map((word) => [word, marked(word)]));
  if (Array.isArray(data.settings.slides)) data.settings.slides = data.settings.slides.map((slide) => ({ ...slide, ...own }));
  else Object.assign(data.settings, own);
  return data;
}

/** `{ <skin id>: words }` for every section design; `module`: the app's storefront module. */
export function drawnWords(contract, manifest, module) {
  return Object.fromEntries(manifest.storefront.skins.flatMap((skin) => {
    const words = contract.STOREFRONT_SECTION_WORDS[skin.target.replace(/^section:/, "")];
    if (!skin.target.startsWith("section:") || !words) return [];
    const jobs = settingsTried(contract, skin.settings).map((settings, index) => ({
      id: `${skin.id}:${index}`, kind: "skin", target: skin.target, component: skin.id, instanceId: skin.id, settings, data: dataWithWords(contract, skin.target, words),
    }));
    const drawn = jobs.map((job) => module.render({ abi: contract.STOREFRONT_COMPONENT_ABI, context: contract.fixtureContext(), jobs: [job] }).results[0]?.html ?? "").join("");
    return [[skin.id, words.filter((word) => drawn.includes(MARK[word]))]];
  }));
}

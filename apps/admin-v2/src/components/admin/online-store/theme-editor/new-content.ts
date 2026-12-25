/**
 * What a merchant adds to a page arrives filled in (section-samples.ts): a
 * new section, or a new block in one. Loaded with the settings panes, after
 * the editor's first render.
 */
import {
  STOREFRONT_DEFAULT_FOCAL_POINT,
  storefrontBlockSample,
  storefrontNextSectionId,
  storefrontSectionSample,
  type StorefrontSampleRecords,
  type StorefrontSection as Section,
  type StorefrontSectionType,
} from "@scalius/shared/storefront-theme";
import { settingDefault } from "../schema-form/introspect";
import { blockList, blockListSpec, canAddBlock, withBlockList } from "./editor-state";

/** A platform section of a type with its sample content, with a free id. */
export function newSection(type: StorefrontSectionType, sections: readonly Section[], samples: StorefrontSampleRecords): Section {
  return storefrontSectionSample(type, storefrontNextSectionId(type, sections), samples) as Section;
}

/** A new block with its sample content (else its defaults, a slide's focal points centred), or null when the list is full or absent. */
function newBlock(section: Section, path: string, samples: StorefrontSampleRecords): unknown {
  if (section.type === "app") return null;
  const spec = blockListSpec(section.type, path, section.settings);
  if (!spec || !canAddBlock(section, path)) return null;
  const sample = storefrontBlockSample(section.type, path, blockList(section, path).length, samples);
  if (sample) return sample;
  const value = settingDefault({ ...spec.item, nullable: false });
  if (path === "slides" && value && typeof value === "object") {
    return { ...value, focalPoint: { ...STOREFRONT_DEFAULT_FOCAL_POINT } };
  }
  return value;
}

export function addBlock(section: Section, path: string, samples: StorefrontSampleRecords): Section | null {
  const block = newBlock(section, path, samples);
  return block === null ? null : withBlockList(section, path, [...blockList(section, path), block]);
}

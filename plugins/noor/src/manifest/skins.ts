// The app's skins: what it adds to two of the store's own sections. A skin
// gets the section's data from the store (its photo, products and words) and
// has a setting only for what the store has no field for. Each `id` is a key
// of `skins` in storefront.tsx.
import { photoSide, points, spacing, tone } from "./fields";
import { COMMON, PARTS } from "./words";

const { look, story } = PARTS;

export const skins = [
  {
    id: "noor_look", target: "section:lookbook", name: look.name, description: look.description,
    settings: [
      {
        key: "hotspots", label: COMMON.points, type: "list", itemLabel: COMMON.point, max: 6,
        fields: [
          { key: "x", label: look.across, type: "number", default: 50, min: 0, max: 100 },
          { key: "y", label: look.down, type: "number", default: 50, min: 0, max: 100 },
          { key: "title", label: COMMON.title, type: "text", required: true, maxLength: 60 },
          { key: "text", label: COMMON.text, type: "text", maxLength: 120 },
          { key: "link", label: COMMON.link, type: "link" },
        ],
      },
      photoSide, tone("plain"), spacing("m"),
    ],
  },
  {
    id: "noor_story", target: "section:editorial", name: story.name, description: story.description,
    settings: [
      points,
      {
        key: "stats", label: story.numbers, type: "list", itemLabel: story.number, max: 4,
        fields: [{ key: "value", label: story.number, type: "text", required: true, maxLength: 12 }, { key: "label", label: story.label, type: "text", required: true, maxLength: 40 }],
      },
      { key: "align", label: COMMON.align, type: "select", default: "start", options: [{ value: "start", label: COMMON.left }, { value: "center", label: COMMON.centre }] },
      { key: "size", label: story.headingSize, type: "select", default: "m", options: [{ value: "m", label: COMMON.medium }, { value: "l", label: COMMON.large }] },
      tone("plain"), spacing("m"),
    ],
  },
] as const;

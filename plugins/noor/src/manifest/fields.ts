// Settings that many parts share, each written once. `as const` keeps their
// literal types, so a component's settings are typed from the manifest
// (`Settings<"section", "video">` in components/ui.tsx).
import { COMMON, HELP } from "./words";

const choice = <const Value extends string, Label>(value: Value, label: Label) => ({ value, label });

export const smallHeading = { key: "eyebrow", label: COMMON.smallHeading, type: "text", maxLength: 60 } as const;
export const heading = { key: "heading", label: COMMON.heading, type: "text", maxLength: 120 } as const;
export const text = { key: "text", label: COMMON.text, type: "textarea", maxLength: 400 } as const;
export const buttonFields = [
  { key: "cta_label", label: COMMON.buttonText, type: "text", maxLength: 40 },
  { key: "cta_link", label: COMMON.buttonLink, type: "link" },
] as const;
export const points = {
  key: "points", label: COMMON.points, type: "list", itemLabel: COMMON.point, max: 6,
  fields: [{ key: "text", label: COMMON.point, type: "text", required: true, maxLength: 120 }],
} as const;

const TONES = [choice("plain", COMMON.page), choice("soft", COMMON.soft), choice("ink", COMMON.dark), choice("accent", COMMON.brand)] as const;
/** A section's ground: the page, a soft panel, dark, or the brand colour. */
export const tone = <const Value extends "plain" | "soft">(value: Value) =>
  ({ key: "tone", label: COMMON.background, type: "select", default: value, options: TONES }) as const;
export const spacing = <const Value extends "s" | "m">(value: Value) => ({
  key: "spacing", label: COMMON.spacing, type: "select", default: value,
  options: [choice("s", COMMON.small), choice("m", COMMON.medium), choice("l", COMMON.large)],
}) as const;

export const photoSide = { key: "image_side", label: COMMON.photoSide, type: "select", default: "start", options: [choice("start", COMMON.left), choice("end", COMMON.right)] } as const;
export const POSITIONS = [choice("start", COMMON.left), choice("center", COMMON.centre), choice("end", COMMON.right)] as const;
export const heroHeight = {
  key: "height", label: COMMON.height, type: "select", default: "l",
  options: [choice("s", COMMON.small), choice("m", COMMON.medium), choice("l", COMMON.large), choice("screen", COMMON.fullScreen)],
} as const;
export const phoneForOrders = { key: "phone", label: COMMON.phoneForOrders, type: "text", maxLength: 20 } as const;

/** An icon of the store's own list, the merchant's picture, or none. */
export const icon = <const Value extends "check" | "truck">(value: Value) => ({ key: "icon", label: COMMON.icon, type: "icon", default: value }) as const;

/** How large each photo is drawn (px, on a window 1440 and 390 wide): the editor shows it in that frame and names the size to make it in. */
export const FRAMES = {
  /** Beside words. */
  split: { computer: { width: 600, height: 640 }, phone: { width: 358, height: 448 } },
  review: { computer: { width: 400, height: 300 }, phone: { width: 336, height: 252 } },
  video: { computer: { width: 1280, height: 720 }, phone: { width: 358, height: 201 } },
  /** One of three in a row, the usual wall. */
  wall: { computer: { width: 420, height: 420 }, phone: { width: 176, height: 176 } },
  point: { computer: { width: 400, height: 300 }, phone: { width: 112, height: 112 } },
} as const;

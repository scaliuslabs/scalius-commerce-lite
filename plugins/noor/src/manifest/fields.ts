// Settings that many parts share, each written once. `as const` keeps their
// literal types, so a component's settings are typed from the manifest
// (`Settings<"section", "video">` in components/ui.tsx).
import { COMMON, HELP, ICONS } from "./words";

const choice = <const Value extends string, Label>(value: Value, label: Label) => ({ value, label });

export const smallHeading = { key: "eyebrow", label: COMMON.smallHeading, type: "text", maxLength: 60 } as const;
export const heading = { key: "heading", label: COMMON.heading, type: "text", maxLength: 120 } as const;
export const text = { key: "text", label: COMMON.text, type: "textarea", maxLength: 400 } as const;
export const linkFields = [
  { key: "link", label: COMMON.link, type: "link" },
  { key: "link_label", label: COMMON.linkText, type: "text", maxLength: 40 },
] as const;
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
/** A banner's ground: always a surface of its own. */
export const bannerTone = <const Value extends "soft" | "ink">(value: Value) =>
  ({ key: "tone", label: COMMON.colours, type: "select", default: value, options: [TONES[1], TONES[2], TONES[3]] }) as const;
export const spacing = <const Value extends "s" | "m">(value: Value) => ({
  key: "spacing", label: COMMON.spacing, type: "select", default: value,
  options: [choice("none", COMMON.none), choice("s", COMMON.small), choice("m", COMMON.medium), choice("l", COMMON.large)],
}) as const;

export const photoSide = { key: "image_side", label: COMMON.photoSide, type: "select", default: "start", options: [choice("start", COMMON.left), choice("end", COMMON.right)] } as const;
export const POSITIONS = [choice("start", COMMON.left), choice("center", COMMON.centre), choice("end", COMMON.right)] as const;
export const heroHeight = {
  key: "height", label: COMMON.height, type: "select", default: "l",
  options: [choice("s", COMMON.small), choice("m", COMMON.medium), choice("l", COMMON.large), choice("screen", COMMON.fullScreen)],
} as const;
export const scrim = {
  key: "scrim", label: COMMON.darken, type: "select", default: "soft",
  options: [choice("none", COMMON.no), choice("soft", COMMON.aLittle), choice("strong", COMMON.more)],
} as const;
export const secondsPerSlide = { key: "interval", label: COMMON.secondsPerSlide, type: "number", default: 6, min: 3, max: 12, integer: true } as const;
export const phoneForOrders = { key: "phone", label: COMMON.phoneForOrders, type: "text", maxLength: 20 } as const;

/** An icon of components/icons.tsx, by name. */
export const icon = <const Value extends keyof typeof ICONS>(value: Value) => ({
  key: "icon", label: COMMON.icon, type: "select", default: value,
  options: (Object.keys(ICONS) as Array<keyof typeof ICONS>).map((name) => choice(name, ICONS[name])),
}) as const;

/** A products skin: its own small words, then a link that falls back to the products' own page. */
export const productFields = [smallHeading, text, { ...linkFields[0], help: HELP.ownListing }, linkFields[1]] as const;

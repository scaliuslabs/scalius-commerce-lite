// What a layout (layouts.ts) is named by, on its own so blocks and pages can name one.
import { z } from "zod";

/** Chosen for a thing: the theme's own default, whatever its category says. Never a layout's id. */
export const STOREFRONT_DEFAULT_LAYOUT = "default";
/** A letter first, so a record of layouts keeps its order. */
const LAYOUT_ID = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, "Use lowercase letters, numbers and dashes, a letter first.");

/** A layout's id. */
export const storefrontLayoutIdSchema = LAYOUT_ID.refine((id) => id !== STOREFRONT_DEFAULT_LAYOUT, "\"default\" is the theme's own layout.");
/** What a thing may name: a layout, or `default`. */
export const storefrontLayoutChoiceSchema = LAYOUT_ID;
/** The most named layouts a document holds: the merchant's, the changed ready-made ones and those a theme brought. */
export const STOREFRONT_LAYOUTS_MAX = 60;

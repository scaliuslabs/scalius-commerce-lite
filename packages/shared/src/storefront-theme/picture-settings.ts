// How a picture lies in the place a merchant put it: filling it, or whole, and
// which part of it stays in view where the place cuts it. The same two settings
// beside every picture of the theme; what a place does without them, how large
// it is and what suits it is pictures.ts.
import { z } from "zod";
import { STOREFRONT_PICTURE_FITS, type StorefrontPictureFit } from "../plugins/storefront-protocol";

/**
 * Where a photo's subject is, as percentages of its width (`x`) and height
 * (`y`): a cropped banner keeps that point in frame.
 */
export const storefrontFocalPointSchema = z.object({
  x: z.number().min(0).max(100),
  y: z.number().min(0).max(100),
}).strict();
export type StorefrontFocalPoint = z.infer<typeof storefrontFocalPointSchema>;
export const STOREFRONT_DEFAULT_FOCAL_POINT: Readonly<StorefrontFocalPoint> = Object.freeze({ x: 50, y: 50 });

/** `fill`: the picture fills its place, what does not fit is cut. `whole`: nothing of it is cut. Absent: the place's own way. */
export const storefrontPictureFitSchema = z.enum(STOREFRONT_PICTURE_FITS);
export { STOREFRONT_PICTURE_FITS };
export type { StorefrontPictureFit };

/** Keys that belong to the picture beside them: the editor draws them in its one picture field. */
export const STOREFRONT_PICTURE_KEYS = ["fit", "focalPoint", "phoneFit", "phoneFocalPoint"] as const;

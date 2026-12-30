/** What a photo our own pages send is stored as. Apart from `still-photo.ts`, which reads the bytes on the server only. */
export const STILL_PHOTO_TYPES = ["image/webp", "image/jpeg"] as const;
export type StillPhotoType = (typeof STILL_PHOTO_TYPES)[number];

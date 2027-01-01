// The signs of Noor's own controls (arrows, play, call), drawn inline: an icon
// costs no request, takes the text colour and the shop's own line weight. The
// icons a merchant chooses are the store's (the SDK's Icon).

import { raw, type Html } from "@scalius/plugin-sdk/storefront";

const PATHS = {
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  back: '<path d="M19 12H5M11 6l-6 6 6 6"/>',
  whatsapp: '<path d="M4 20l1.3-4A8 8 0 1 1 8 18.7L4 20z"/><path d="M9 9c0 3 3 6 6 6l1-1.5-2-1-1 .8c-1-.5-1.8-1.3-2.3-2.3l.8-1-1-2L9 9z"/>',
  phone: '<path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z"/>',
  play: '<path d="M8 5v14l11-7L8 5z"/>',
} as const;

type IconName = keyof typeof PATHS;

/** Icons that point along the line of text: they mirror on a right-to-left page (storefront.css). */
const DIRECTIONAL = new Set<IconName>(["arrow", "back"]);

export function Icon({ name, size = 20, label }: { name: IconName; size?: number; label?: string }): Html {
  const a11y = label ? `role="img" aria-label="${label.replace(/[<>&"]/g, "")}"` : 'aria-hidden="true" focusable="false"';
  return raw(`<svg class="noor-icon${DIRECTIONAL.has(name) ? " is-dir" : ""}" width="${size}" height="${size}" viewBox="0 0 24 24" data-icon fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" ${a11y}>${PATHS[name]}</svg>`);
}

/**
 * Where a channel's sending is set up on Settings → Notifications: a hint that
 * says to set a channel up links straight to its fields (`#sending-sms` opens
 * the dialog, `#storeEmail` outlines the card). Its own module so a page
 * linking here does not load the Notifications screen.
 */
export const SENDING_DIALOG = { sms: "sending-sms", whatsapp: "sending-whatsapp" } as const;

export const sendingSetup = (channel: "email" | "sms" | "whatsapp") => (channel === "email"
  ? { to: "/admin/settings/notifications", search: { part: "email" }, hash: "storeEmail" } as const
  : { to: "/admin/settings/notifications", search: { part: "sending" }, hash: SENDING_DIALOG[channel] } as const);

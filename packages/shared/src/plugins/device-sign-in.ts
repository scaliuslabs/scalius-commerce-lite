/**
 * What an app's own device outside the dashboard (its phone app, a card
 * reader) speaks to the store: sealed (contract-tables.ts), since such a
 * device is updated by its owner and not with the store. The API's test
 * signs one in with these words alone.
 */
export const APP_DEVICE_SIGN_IN = {
  /** Asks for a code to show. */
  start: {
    path: "/api/v1/app-sign-in/start",
    sends: ["appId", "deviceName"],
    answers: { 200: ["deviceCode", "expiresInSeconds", "intervalSeconds", "userCode", "verificationUri"] },
  },
  /** Asks whether a person allowed it. */
  token: {
    path: "/api/v1/app-sign-in/token",
    sends: ["deviceCode"],
    answers: { 200: ["status", "token"], 202: ["intervalSeconds", "status"] },
    status: { 200: "allowed", 202: "waiting" },
    /** The code was refused, or its time is over. */
    over: { status: 410, code: "sign_in_over" },
  },
  /** Signs itself out. */
  end: { path: "/api/v1/app-sign-in/end", sends: [], answers: { 200: ["status"] }, status: { 200: "ended" } },
  /** Calls an admin route the manifest marks `external`; 401 once the sign-in ended. */
  call: { path: "/api/v1/plugins/{appId}/admin/{route}", header: "Authorization", scheme: "Bearer", signedOut: 401 },
} as const;

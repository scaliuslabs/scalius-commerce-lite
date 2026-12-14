/**
 * An error whose message is already worded for the merchant, in the
 * dashboard's language (a save the page refused before sending, a partial
 * bulk result). `getServerFnError` shows exactly these messages and no other
 * `Error.message`: any other error (a thrown "Export failed with 500", a
 * library's text) is developer English and gets the screen's own words.
 */
export class MerchantError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MerchantError";
  }
}

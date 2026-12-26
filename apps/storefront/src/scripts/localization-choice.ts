/**
 * A country or language chosen in a /localization form goes at once; its button is only for a page without JavaScript.
 * Any such form of the page, a theme's header included.
 */
import { MARKET_SELECTION_PATH } from "@scalius/shared/markets";

document.addEventListener("change", ({ target }) => {
  if (target instanceof HTMLSelectElement && target.form?.getAttribute("action") === MARKET_SELECTION_PATH) target.form.requestSubmit();
});

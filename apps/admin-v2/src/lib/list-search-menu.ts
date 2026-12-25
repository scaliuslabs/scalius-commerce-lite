// The menu opens every list whole: a search left in one hid the orders that
// came since. Loaded with the lists' toolbar, the one place a term is typed,
// so the shell every page loads carries none of it.
import { keepListSearches } from "./list-search";

if (typeof window !== "undefined") {
  // The menu's links (`data-menu`, AppSidebar), before the router reads the click; a new tab leaves this one as it is.
  window.addEventListener("click", (event) => {
    if (!event.metaKey && !event.ctrlKey && (event.target as Element).closest("[data-menu] a")) keepListSearches({});
  }, true);
}

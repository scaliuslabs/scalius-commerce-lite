import { createContext } from "react";

/** How an option that is a landing page of the theme starts its id. */
export const LANDING_PAGE_OPTION = "landing:";

/** The theme's landing pages (they live in its document, not among the store's pages): the theme editor's links and the menus offer them with the pages. */
export const LandingPageLinks = createContext<ReadonlyArray<{ slug: string; title: string }>>([]);

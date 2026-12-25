import { createContext, useContext } from "react";

/** The language a form's starter words are written in (a banner's new button). */
export const StarterLanguage = createContext("en");
export const useStarterLanguage = () => useContext(StarterLanguage);

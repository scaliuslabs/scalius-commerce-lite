import { useMediaQuery } from "./use-media-query";

/** A phone's width, right from the first draw: a guess corrected later draws a whole page twice. */
export function useIsMobile() {
  return useMediaQuery("(max-width: 767px)");
}

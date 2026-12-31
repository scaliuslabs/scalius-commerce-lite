/**
 * What the themes page loads once it stands, in one file asked for on idle: a
 * theme's window, the menu behind the "…" and what any of it does to the
 * draft. A press finds it there, and the page draws without it.
 */
import { ahead } from "~/lib/ahead";

export const loadThemeLater = ahead(() => import("./theme-later-parts"));

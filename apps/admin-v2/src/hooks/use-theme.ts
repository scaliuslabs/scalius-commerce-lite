import { useSyncExternalStore } from "react";

/**
 * Light/dark theme. index.html owns the `dark` class: before first paint and
 * whenever the device or another tab changes it, it applies the merchant's
 * saved choice (localStorage "theme"), otherwise the device's theme. This
 * module reads that class for React and saves a new choice.
 */
export type Theme = "light" | "dark";
/** What the merchant picked: a fixed theme, or follow the device. */
export type ThemePreference = Theme | "system";

const STORAGE_KEY = "theme";
const listeners = new Set<() => void>();

function savedTheme(): Theme | null {
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    return value === "dark" || value === "light" ? value : null;
  } catch {
    return null;
  }
}

function systemTheme(): Theme {
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function currentTheme(): Theme {
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

function applyTheme(theme: Theme): void {
  document.documentElement.classList.toggle("dark", theme === "dark");
  for (const listener of listeners) listener();
}

function setTheme(theme: Theme): void {
  setThemePreference(theme);
}

/** "system" forgets the saved choice, so the device theme applies again. */
function setThemePreference(preference: ThemePreference): void {
  try {
    if (preference === "system") localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, preference);
  } catch {
    // Private mode: the choice lasts for this page only.
  }
  applyTheme(preference === "system" ? systemTheme() : preference);
}

function currentPreference(): ThemePreference {
  return savedTheme() ?? "system";
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // A change that did not come from here: the device's, or another tab's.
  const observer = new MutationObserver(listener);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  return () => {
    listeners.delete(listener);
    observer.disconnect();
  };
}

export function useTheme(): {
  theme: Theme;
  preference: ThemePreference;
  setTheme: (theme: Theme) => void;
  setPreference: (preference: ThemePreference) => void;
  toggleTheme: () => void;
} {
  const theme = useSyncExternalStore(subscribe, currentTheme, () => "light" as Theme);
  const preference = useSyncExternalStore(subscribe, currentPreference, () => "system" as ThemePreference);
  return {
    theme,
    preference,
    setTheme,
    setPreference: setThemePreference,
    toggleTheme: () => setTheme(theme === "dark" ? "light" : "dark"),
  };
}

export type ThemePref = "auto" | "light" | "dark";
export type Theme = "light" | "dark";

export const THEME_KEY = "my-copilot-remote.theme";

// Keep in sync with public/theme-init.js and the --bg values in styles.css.
const BAR_COLOR: Record<Theme, string> = { dark: "#0f172a", light: "#f8fafc" };

export interface ReadableStorage {
  getItem(key: string): string | null;
}
export interface WritableStorage {
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}
export interface ThemeDoc {
  documentElement: { setAttribute(name: string, value: string): void; removeAttribute(name: string): void };
  querySelector(selector: string): { setAttribute(name: string, value: string): void } | null;
}

export function parsePref(v: unknown): ThemePref {
  return v === "light" || v === "dark" ? v : "auto";
}

export function effectiveTheme(pref: ThemePref, systemDark: boolean): Theme {
  if (pref === "auto") return systemDark ? "dark" : "light";
  return pref;
}

export function loadPref(storage: ReadableStorage | undefined): ThemePref {
  try {
    return parsePref(storage?.getItem(THEME_KEY));
  } catch {
    return "auto";
  }
}

export function savePref(pref: ThemePref, storage: WritableStorage | undefined): void {
  try {
    if (pref === "auto") storage?.removeItem(THEME_KEY);
    else storage?.setItem(THEME_KEY, pref);
  } catch {
    // Private browsing: the choice just lasts for this page.
  }
}

/** Auto leaves the attribute off so the CSS media query decides; an explicit choice overrides it. */
export function applyTheme(pref: ThemePref, systemDark: boolean, doc: ThemeDoc): void {
  if (pref === "auto") doc.documentElement.removeAttribute("data-theme");
  else doc.documentElement.setAttribute("data-theme", pref);
  doc.querySelector('meta[name="theme-color"]')?.setAttribute("content", BAR_COLOR[effectiveTheme(pref, systemDark)]);
}

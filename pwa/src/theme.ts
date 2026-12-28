import { useCallback, useEffect, useState } from "react";
import { applyTheme, effectiveTheme, loadPref, savePref, type Theme, type ThemePref } from "./theme-core";

export type { Theme, ThemePref };

function browserStorage(): Storage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    // Access itself throws when storage is blocked.
    return undefined;
  }
}

const DARK_QUERY = "(prefers-color-scheme: dark)";

export function useTheme(): { pref: ThemePref; theme: Theme; setPref: (p: ThemePref) => void } {
  const [pref, setPrefState] = useState<ThemePref>(() => loadPref(browserStorage()));
  const [systemDark, setSystemDark] = useState(() => window.matchMedia(DARK_QUERY).matches);

  useEffect(() => {
    const mq = window.matchMedia(DARK_QUERY);
    const onChange = () => setSystemDark(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => applyTheme(pref, systemDark, document), [pref, systemDark]);

  const setPref = useCallback((p: ThemePref) => {
    savePref(p, browserStorage());
    setPrefState(p);
  }, []);

  return { pref, theme: effectiveTheme(pref, systemDark), setPref };
}

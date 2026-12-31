import { useCallback, useEffect, useState } from "react";
import { followTheme, loadTheme, setTheme, type Theme } from "./web-ui.js";

/** The theme all three pages share, and the switch for it. */
export function useTheme(): [Theme, () => void] {
  const [theme, show] = useState<Theme>(loadTheme);
  useEffect(() => followTheme(show), []);
  const toggle = useCallback(() => {
    const next: Theme = theme === "dark" ? "light" : "dark";
    setTheme(next);
    show(next);
  }, [theme]);
  return [theme, toggle];
}

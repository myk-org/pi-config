/**
 * What PiDash, PiDiff and the Status Page share: saved choices, theme, the links to each other, the sidebar width.
 * Plain JavaScript, because `statuspage.py` puts this file into its page as it is (without `export`).
 */

/** Saved in cookies: the three pages differ only in the port, which cookies ignore and `localStorage` does not. */
export function loadChoice(name) {
  try {
    const found = document.cookie.split("; ").find((entry) => entry.startsWith(`${name}=`));
    return found ? decodeURIComponent(found.slice(name.length + 1)) : null;
  } catch {
    return null;
  }
}

export function saveChoice(name, value) {
  try {
    document.cookie = `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=31536000; SameSite=Lax`;
  } catch {
    // Blocked storage: the choice lasts as long as the page.
  }
}

const THEME_CHOICE = "pi-theme";

/** Dark unless the user chose light. */
export function loadTheme() {
  let theme = loadChoice(THEME_CHOICE);
  try {
    // Where older versions of PiDash and PiDiff kept it.
    theme ??= localStorage.getItem("pidash-theme");
  } catch {
    // Blocked storage.
  }
  return theme === "light" ? "light" : "dark";
}

export function applyTheme(theme) {
  const root = document.documentElement;
  root.classList.toggle("dark", theme === "dark");
  root.dataset.theme = theme;
  // Form controls, scrollbars and the browser's own parts.
  root.style.colorScheme = theme;
}

export function setTheme(theme) {
  applyTheme(theme);
  saveChoice(THEME_CHOICE, theme);
}

/** Calls back when the user returns to this page, which is when another page may have changed the theme. */
export function followTheme(onTheme) {
  const update = () => {
    if (document.hidden) return;
    const theme = loadTheme();
    applyTheme(theme);
    onTheme(theme);
  };
  document.addEventListener("visibilitychange", update);
  window.addEventListener("focus", update);
  return () => {
    document.removeEventListener("visibilitychange", update);
    window.removeEventListener("focus", update);
  };
}

/** Puts `next` into the address, so that Back returns to `before`. Both are queries like `?session=<id>`. */
export function goToPlace(before, next) {
  if (before === next) return;
  if (before) window.history?.replaceState(null, "", before);
  window.history?.pushState(null, "", next);
}

const SERVICES = [["pidash", "PiDash"], ["pidiff", "PiDiff"], ["statuspage", "Status"]];

/**
 * Fills `nav` with the links between the three pages. `urls` has the address of each one that runs. `place` is what the
 * user looks at, and every page understands it: `?session=<id>&worktree=<folder>`.
 */
export function renderServiceNav(nav, current, urls, place = {}) {
  const params = new URLSearchParams();
  if (place.session) params.set("session", place.session);
  if (place.worktree) params.set("worktree", place.worktree);
  const query = params.size > 0 ? `?${params}` : "";
  nav.className = "pi-services";
  nav.setAttribute("aria-label", "PiDash, PiDiff and Status Page");
  nav.replaceChildren(...SERVICES.map(([id, label]) => {
    const link = document.createElement("a");
    link.textContent = label;
    if (id === current) link.setAttribute("aria-current", "page");
    else if (urls[id]) link.href = `${urls[id].replace(/\/+$/, "")}/${query}`;
    else {
      link.setAttribute("aria-disabled", "true");
      link.title = `${label} is not running or not reachable from here`;
    }
    return link;
  }));
}

export const SIDEBAR_WIDTH = { min: 200, max: 600, initial: 280, step: 16 };
const SIDEBAR_WIDTH_CHOICE = "pi-sidebar-width";

const clampSidebarWidth = (width) => Math.round(Math.max(SIDEBAR_WIDTH.min, Math.min(SIDEBAR_WIDTH.max, width)));

export function loadSidebarWidth(fallback = SIDEBAR_WIDTH.initial) {
  return clampSidebarWidth(Number(loadChoice(SIDEBAR_WIDTH_CHOICE)) || Number(fallback) || SIDEBAR_WIDTH.initial);
}

/** Makes `handle` the resize bar of the sidebar left of it. Returns a function that detaches it. */
export function attachSidebarResize(handle, onWidth, fallback) {
  let width = loadSidebarWidth(fallback);
  let drag = null;
  const show = (next) => {
    width = clampSidebarWidth(next);
    handle.setAttribute("aria-valuenow", String(width));
    onWidth(width);
  };
  const save = () => saveChoice(SIDEBAR_WIDTH_CHOICE, String(width));
  const listeners = {
    pointerdown(event) {
      if (event.button !== 0) return;
      event.preventDefault();
      handle.focus({ preventScroll: true });
      handle.setPointerCapture(event.pointerId);
      drag = { x: event.clientX, width };
    },
    pointermove(event) {
      if (drag) show(drag.width + event.clientX - drag.x);
    },
    // Fires after a release and after a cancel.
    lostpointercapture() {
      if (!drag) return;
      drag = null;
      save();
    },
    dblclick() {
      show(SIDEBAR_WIDTH.initial);
      save();
    },
    keydown(event) {
      const next = {
        ArrowLeft: width - SIDEBAR_WIDTH.step,
        ArrowRight: width + SIDEBAR_WIDTH.step,
        Home: SIDEBAR_WIDTH.min,
        End: SIDEBAR_WIDTH.max,
      }[event.key];
      if (next === undefined || event.altKey || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      event.stopPropagation();
      show(next);
      save();
    },
  };
  const attributes = {
    role: "separator",
    tabindex: "0",
    title: "Drag to resize, double click for the default width",
    "aria-label": "Resize sidebar",
    "aria-orientation": "vertical",
    "aria-valuemin": String(SIDEBAR_WIDTH.min),
    "aria-valuemax": String(SIDEBAR_WIDTH.max),
  };
  for (const [name, value] of Object.entries(attributes)) handle.setAttribute(name, value);
  for (const [name, listener] of Object.entries(listeners)) handle.addEventListener(name, listener);
  show(width);
  return () => {
    for (const [name, listener] of Object.entries(listeners)) handle.removeEventListener(name, listener);
  };
}

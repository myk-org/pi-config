/**
 * The sidebar width of PiDash, PiDiff and the Status Page: drag, arrow keys, double click for the default.
 * Plain JavaScript, because `statuspage.py` puts this file into its page as it is (without `export`).
 */

export const SIDEBAR_WIDTH = { min: 200, max: 600, initial: 280, step: 16 };
const SIDEBAR_WIDTH_KEY = "pi-sidebar-width";

const clampSidebarWidth = (width) => Math.round(Math.max(SIDEBAR_WIDTH.min, Math.min(SIDEBAR_WIDTH.max, width)));

export function loadSidebarWidth(fallback = SIDEBAR_WIDTH.initial) {
  let stored = 0;
  try {
    stored = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
  } catch {
    // Blocked storage: the width lasts as long as the page.
  }
  return clampSidebarWidth(stored || Number(fallback) || SIDEBAR_WIDTH.initial);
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
  const save = () => {
    try {
      localStorage.setItem(SIDEBAR_WIDTH_KEY, String(width));
    } catch {
      // See loadSidebarWidth.
    }
  };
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

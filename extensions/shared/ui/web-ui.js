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
    else if (urls[id]) link.href = `${urls[id].replace(/\/+$/, "")}/${query || (id === "pidiff" ? "?view=sessions" : "")}`; // Without a place PiDiff shows its list of sessions.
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

/** A small DOM element. Text is always set as text, never as HTML. */
function element(tag, properties = {}, ...children) {
  const el = Object.assign(document.createElement(tag), properties);
  el.append(...children);
  return el;
}

/** Shows a dialog that removes itself when it closes. Its `returnValue` is what `close()` got. */
function showDialog(label, onClose, ...children) {
  const dialog = element("dialog", { className: "pi-dialog" }, ...children);
  dialog.setAttribute("aria-label", label);
  dialog.addEventListener("click", (event) => { if (event.target === dialog) dialog.close(""); });
  dialog.addEventListener("close", () => { dialog.remove(); onClose?.(dialog.returnValue); });
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

/** Asks before something is lost. */
export function askFirst(question, action) {
  return new Promise((resolve) => {
    const cancel = element("button", { type: "button", textContent: "Cancel" });
    const confirm = element("button", { type: "button", textContent: action, className: "pi-danger" });
    const dialog = showDialog(question, (value) => resolve(value === "yes"),
      element("p", { textContent: question }), element("div", { className: "pi-dialog-actions" }, cancel, confirm));
    cancel.addEventListener("click", () => dialog.close(""));
    confirm.addEventListener("click", () => dialog.close("yes"));
  });
}

/** Keys that PiDash lets the user change. Saved for all pages: `{ [id]: key }`, only the changed ones. */
const KEYS_CHOICE = "pi-keys";
const PLACE_KEYS = { "session-switcher": "Ctrl+K", "prev-session": "Ctrl+ArrowUp", "next-session": "Ctrl+ArrowDown" };
for (let n = 1; n <= 9; n++) PLACE_KEYS[`session-${n}`] = `Ctrl+${n}`;

/** Null when the user never changed a key. */
export function loadKeys() {
  try {
    const keys = JSON.parse(loadChoice(KEYS_CHOICE) ?? "null");
    if (!keys || typeof keys !== "object") return null;
    return Object.fromEntries(Object.entries(keys).filter(([, key]) => typeof key === "string"));
  } catch {
    return null;
  }
}

export function saveKeys(keys) {
  saveChoice(KEYS_CHOICE, JSON.stringify(keys));
}

export function matchesKeybinding(event, binding) {
  const parts = binding.split("+");
  if (parts.includes("Ctrl") !== (event.ctrlKey || event.metaKey)) return false;
  if (parts.includes("Alt") !== event.altKey || parts.includes("Shift") !== event.shiftKey) return false;
  const key = parts.filter((part) => !["Ctrl", "Alt", "Shift"].includes(part))[0] || "";
  return (event.key.length === 1 ? event.key.toUpperCase() : event.key) === key;
}

/**
 * The keys of PiDash for PiDiff and the Status Page: a finder, previous and next, and the first nine places.
 * `page` has `word` ("session" or "project"), `places()` as `{ id, label, detail }`, `current()` and `open(id)`.
 */
export function attachPlaceKeys(page) {
  const keyOf = (id) => loadKeys()?.[id] || PLACE_KEYS[id];

  function find() {
    const input = element("input", { type: "search", placeholder: `Find a ${page.word}` });
    input.setAttribute("aria-label", input.placeholder);
    const list = element("div", { className: "pi-dialog-list" });
    const fill = () => {
      const text = input.value.trim().toLowerCase();
      const found = page.places().filter(({ label, detail }) => `${label} ${detail ?? ""}`.toLowerCase().includes(text));
      list.replaceChildren(...found.map(({ id, label, detail }) => {
        const row = element("button", { type: "button" }, element("span", { textContent: label }), element("small", { textContent: detail ?? "" }));
        if (id === page.current()) row.setAttribute("aria-current", "true");
        row.addEventListener("click", () => { dialog.close(""); page.open(id); });
        return row;
      }));
      if (found.length === 0) list.append(element("p", { textContent: `No ${page.word} found` }));
    };
    fill();
    const dialog = showDialog(input.placeholder, null, input, list);
    input.addEventListener("input", fill);
    dialog.addEventListener("keydown", (event) => {
      const rows = [...list.querySelectorAll("button")];
      const at = rows.indexOf(document.activeElement);
      if (event.key === "ArrowDown") (rows[at + 1] ?? rows[at])?.focus();
      else if (event.key === "ArrowUp") (rows[at - 1] ?? input).focus();
      else if (event.key === "Enter" && at < 0) rows[0]?.click();
      else return;
      event.preventDefault();
    });
  }

  function help() {
    const rows = [
      [`Find a ${page.word}`, keyOf("session-switcher")],
      [`Previous ${page.word}`, keyOf("prev-session")],
      [`Next ${page.word}`, keyOf("next-session")],
      [`Jump to ${page.word} 1 to 9`, `${keyOf("session-1")} … ${keyOf("session-9")}`],
    ].map(([label, key]) => element("div", {}, element("span", { textContent: label }), element("kbd", { textContent: key })));
    showDialog("Keyboard shortcuts", null, element("h2", { textContent: "Keyboard shortcuts" }),
      element("div", { className: "pi-dialog-keys" }, ...rows), element("p", { textContent: "Change them in PiDash, for all three pages." }));
  }

  function onKey(event) {
    // Inside a shadow tree, too. In a text these keys move the cursor, and another place would drop what the user wrote.
    const typing = event.composedPath()[0];
    if (typing?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(typing?.tagName ?? "")) return;
    const id = Object.keys(PLACE_KEYS).find((name) => matchesKeybinding(event, keyOf(name)));
    if (!id || document.querySelector("dialog[open]")) return;
    event.preventDefault();
    if (id === "session-switcher") return find();
    const places = page.places();
    const at = places.findIndex((place) => place.id === page.current());
    const next = id === "prev-session" ? places[at - 1] : id === "next-session" ? places[at + 1] : places[Number(id.slice(8)) - 1];
    if (next) page.open(next.id);
  }
  document.addEventListener("keydown", onKey);
  return { find, help, detach: () => document.removeEventListener("keydown", onKey) };
}

/**
 * The name of a project on a usage page, and the other machines it ran on. A sandboxed peer works in a folder named
 * "workspace", so it goes by its own name and the project of the session that started it.
 */
export function usageProjectLabel(project, projects) {
  const sessions = project.sessions ?? [];
  const list = (values) => [...new Set(values.filter(Boolean))].join(", ");
  const remote = sessions.filter((session) => session.remote);
  const machines = list(remote.map((session) => session.machine));
  const place = remote.length ? (machines ? `remote · ${machines}` : "remote") : "";
  const name = project.project_name || project.project_key;
  if (name !== "workspace" || !sessions.length || !sessions.every((session) => session.is_peer)) return { name, place };
  const startedFrom = ({ parent_session_id: parent }) => {
    // A peer names its parent by session id, or as "<process id>:<folder>".
    const folder = /^\d+:(.+)$/.exec(parent ?? "")?.[1];
    if (folder) return folder.split(/[\\/]/).filter(Boolean).pop();
    return parent && projects.find((other) => other.sessions?.some((session) => session.session_id === parent))?.project_name;
  };
  const peers = list(sessions.map((session) => session.session_name)) || name;
  return { name: [`peer: ${peers}`, list(sessions.map(startedFrom))].filter(Boolean).join(" · "), place };
}

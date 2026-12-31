# Shared UI Components & Theme Tokens

shadcn/ui components and canonical dark theme CSS tokens shared across PiDash, PiDiff, and the built-in Status Page.
PiDash and PiDiff import components via the `@ui` Vite alias and import `theme-tokens.css` directly in their `src/styles.css`,
together with `light-tokens.css` for the light theme and `web-ui.css`.
`scripts/statuspage/statuspage.py` (and `statuspage_server.py` fallback HTML) inlines the three stylesheets into `statuspage.html` via `__SHARED_THEME_CSS__`,
and `web-ui.js` via `__SHARED_WEB_UI_JS__`. That file has what all three pages do the same way: theme, saved choices, the links between them and
the sidebar width. It stays plain JavaScript without imports. Choices are saved in cookies, because the pages run on different ports.

To add a new shared component, place it here and it's automatically
available in both UIs via `import { X } from "@ui/component-name"`.

Components unique to one UI (e.g. pidiff's `switch.tsx`) stay in that UI's
local `components/ui/` directory.

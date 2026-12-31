# Shared UI Components & Theme Tokens

shadcn/ui components and canonical dark theme CSS tokens shared across PiDash, PiDiff, and the built-in Status Page.
PiDash and PiDiff import components via the `@ui` Vite alias and import `theme-tokens.css` directly in their `src/styles.css`,
together with `light-tokens.css` for the light theme (`theme.ts` switches between them).
`scripts/statuspage/statuspage.py` (and `statuspage_server.py` fallback HTML) inlines `theme-tokens.css` into `statuspage.html` via `__SHARED_THEME_CSS__`,
and `sidebar-resize.js` via `__SHARED_SIDEBAR_JS__`. All three pages use that file for the sidebar width, so it stays plain JavaScript.

To add a new shared component, place it here and it's automatically
available in both UIs via `import { X } from "@ui/component-name"`.

Components unique to one UI (e.g. pidiff's `switch.tsx`) stay in that UI's
local `components/ui/` directory.

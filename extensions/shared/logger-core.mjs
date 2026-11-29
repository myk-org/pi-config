/**
 * Canonical logger core shared by `.ts` extensions (`logger.ts`, `file-logger.ts`)
 * and plain-Node `.mjs` scripts (`install-logger.mjs`, `coms-peer-supervisor.mjs`,
 * `podman-peer-image.mjs`, `lsp-broker-daemon.mjs`).
 *
 * `/reload` ESM cache invariant (#1568): Node caches `.mjs` modules for the entire
 * Pi process lifetime across `/reload`. Keep this module's export surface strictly
 * frozen (`oneLine`, `formatErr`, `createLoggerCore`); never add new exports consumed
 * by `.ts` extensions here without migrating extension callers to a `.ts` module.
 */

const LEVELS = ["debug", "info", "warn", "error"];

export function oneLine(value) {
  return value.replace(/\r\n|\r|\n/g, "\\n");
}

export function formatErr(err) {
  if (err instanceof Error) return oneLine(err.stack || err.message);
  return oneLine(String(err));
}

function format(args) {
  return args.map(value => {
    if (typeof value === "string") return value;
    try { return JSON.stringify(value); } catch { return String(value); }
  }).join(" ");
}

/** Canonical logger behavior; adapters only select/filter and persist lines. */
export function createLoggerCore(name, prefix, destination) {
  const emit = (level, args) => {
    try {
      if (!destination.isLevelEnabled(level)) return;
      const last = args.at(-1);
      const hasError = last instanceof Error && args.length > 1;
      const message = oneLine(format(hasError ? args.slice(0, -1) : args));
      const detail = hasError ? ` ${oneLine(last.stack || last.message)}` : "";
      destination.write(`${new Date().toISOString()} [${level}] [${prefix ?? name}] ${message}${detail}\n`);
    } catch {
      // Logging must never affect the caller or leak failures to console/chat.
    }
  };

  return Object.fromEntries([
    ...LEVELS.map(level => [level, (...args) => emit(level, args)]),
    ["isDebugEnabled", () => {
      try { return destination.isLevelEnabled("debug"); } catch { return false; }
    }],
  ]);
}

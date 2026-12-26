/**
 * Publishes the running Pi's own code to the prebuilt extensions.
 *
 * Node loads `extensions-dist` itself, so a Pi import there gives a separate copy of Pi, and a
 * patch on such a copy never reaches the running Pi. Pi's loader handles this TypeScript file, so
 * this import is the real one. `package.json` lists it before `extensions-dist/index.mjs`.
 */

import { createBashToolDefinition, SettingsManager } from "@earendil-works/pi-coding-agent";

export default function publishHostPi(): void {
  (globalThis as Record<symbol, unknown>)[Symbol.for("pi-config.hostSettingsManager")] = SettingsManager;
  (globalThis as Record<symbol, unknown>)[Symbol.for("pi-config.hostCreateBashTool")] = createBashToolDefinition;
}

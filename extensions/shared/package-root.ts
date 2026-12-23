import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_NAME = "pi-orchestrator-config";

/**
 * Resolve the `pi-orchestrator-config` package root from any module URL or path,
 * whether loaded from `extensions/<ext>/` (depth 2) or `extensions-dist/<buildId>/<ext>/` (depth 3).
 */
export function resolvePackageRoot(moduleUrl: string = import.meta.url): string {
  const filePath = moduleUrl.startsWith("file://") ? fileURLToPath(moduleUrl) : moduleUrl;
  const startDir = path.dirname(path.resolve(filePath));

  let dir = startDir;
  let distOrExtParent: string | null = null;
  while (true) {
    const pkgPath = path.join(dir, "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { name?: unknown };
        if (pkg?.name === PACKAGE_NAME) return dir;
      } catch {
        // Ignore unreadable/non-package manifests while walking up.
      }
    }
    if (fs.existsSync(path.join(dir, "settings-keys.json"))) {
      return dir;
    }
    const base = path.basename(dir);
    if (distOrExtParent === null && (base === "extensions-dist" || base === "extensions")) {
      distOrExtParent = path.dirname(dir);
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return distOrExtParent ?? path.resolve(startDir, "..", "..");
}

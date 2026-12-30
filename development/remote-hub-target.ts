/**
 * For deploy-all.sh and deploy-remote.sh. `host` prints the machine of the remote hub from the current settings, or
 * nothing with a local hub. `hash` prints one value for everything the four servers run, so that a deploy without a
 * change to them does not restart them.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { build } from "esbuild";
import { getRemoteHubConfig } from "../extensions/orchestrator/project-settings.js";

const root = path.resolve(import.meta.dirname, "..");

/** The files that are read or served as they are; everything else comes from the imports of the servers. */
const PLAIN = [
  "scripts",
  "extensions/pidash/pidash-ui",
  "extensions/pidiff/pidiff-ui",
  "extensions/shared/ui",
  "package.json",
  "settings-keys.json",
  "Containerfile.peer",
];
// The built UIs count too: another dependency or tool gives another UI from the same sources.
const SKIP = new Set(["node_modules", "__pycache__"]);

function filesIn(relative: string): string[] {
  const full = path.join(root, relative);
  if (!fs.statSync(full).isDirectory()) return [relative];
  return fs.readdirSync(full).filter((name) => !SKIP.has(name)).flatMap((name) => filesIn(path.join(relative, name)));
}

async function serverHash(): Promise<string> {
  const { metafile } = await build({
    absWorkingDir: root,
    entryPoints: ["pi-service", "pi-ws-server", "pidash-server", "pidiff-server"].map((name) => `scripts/${name}.ts`),
    bundle: true,
    format: "esm",
    logLevel: "error",
    metafile: true,
    outdir: "unused",
    packages: "external",
    platform: "node",
    write: false,
  });
  const files = [...new Set([...Object.keys(metafile.inputs), ...PLAIN.flatMap(filesIn)])].sort();
  const hash = createHash("sha256");
  for (const file of files) hash.update(`${file}\0`).update(fs.readFileSync(path.join(root, file))).update("\0");
  return hash.digest("hex").slice(0, 12);
}

if (process.argv[2] === "hash") {
  process.stdout.write(await serverHash());
} else {
  const url = getRemoteHubConfig(root)?.url;
  // `new URL` keeps the brackets of an IPv6 address, ssh does not want them.
  if (url) process.stdout.write(new URL(url).hostname.replace(/^\[|\]$/g, ""));
}

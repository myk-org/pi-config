/**
 * Guard against publishing a lockfile from a library package.
 *
 * `@myk-org/pi-sidecar` shipped `npm-shrinkwrap.json` in its tarball. npm honours a
 * shipped shrinkwrap, so consumers never re-resolved their transitive tree and kept
 * installing the versions the shrinkwrap pinned — here `pi-orchestrator-config@4.3.14`,
 * `transformers@4.2.0`, `adm-zip@0.6.0` and `sharp@0.34.5`, all carrying open
 * advisories. The package.json looked correct from our side while the lockfile
 * silently overrode it.
 *
 * A shrinkwrap or lockfile belongs to an application. A library must never publish one.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// tests/node/packaging -> repo root
const repoRoot = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");

/** Filenames that pin a resolved dependency tree. */
const LOCKFILES = ["npm-shrinkwrap.json", "package-lock.json", "yarn.lock", "pnpm-lock.yaml"];

interface Manifest {
	name: string;
	files?: string[];
}

/** Every workspace package that gets published to a registry. */
const PUBLISHED_MANIFESTS = [
	"package.json",
	"packages/pi-sidecar/package.json",
	"packages/pi-vertex-claude/package.json",
];

describe("published package lockfiles", async () => {
	for (const manifestPath of PUBLISHED_MANIFESTS) {
		const manifest = (await import(join(repoRoot, manifestPath), { with: { type: "json" } })).default as Manifest;

		it(`${manifest.name} publishes no lockfile`, () => {
			const shipped = (manifest.files ?? []).filter((entry) => {
				const bare = entry.replace(/^!/, "").replace(/^\.\//, "");
				return LOCKFILES.includes(bare);
			});
			assert.deepEqual(
				shipped,
				[],
				`remove ${shipped.join(", ")} from files — a published lockfile pins consumers' transitive tree and silently overrides this package's own manifests`,
			);
		});
	}
});

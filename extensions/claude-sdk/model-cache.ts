/** The last model list, so Pi can offer the models at once instead of waiting for `claude`. */
import * as fs from "node:fs";
import * as path from "node:path";
import { createLogger } from "../shared/logger.js";
import { resolvePiAgentDir } from "../shared/pi-agent-dir.js";
import type { ChatModelConfig } from "./models.js";

const log = createLogger("claude-sdk");

export interface ModelCache {
	read(): ChatModelConfig[];
	write(models: ChatModelConfig[]): void;
	clear(): void;
}

export function createModelCache(file = path.join(resolvePiAgentDir(), "claude-agent-sdk", "models.json")): ModelCache {
	return {
		read() {
			try {
				const models: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
				return Array.isArray(models) && models.every((model) => typeof model?.id === "string") ? models : [];
			} catch {
				return []; // no list yet, or not readable: it is read from claude again
			}
		},
		write(models) {
			const temp = `${file}.${process.pid}`;
			try {
				fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
				fs.writeFileSync(temp, JSON.stringify(models));
				fs.renameSync(temp, file);
			} catch (error) {
				log.warn("the model list was not saved", { error: String(error) });
			}
		},
		clear() {
			fs.rmSync(file, { force: true });
		},
	};
}

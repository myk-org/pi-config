/**
 * Package-local logger, because this package is published on its own.
 * Writes ~/.pi/logs/pi-claude-sdk/<session-id>.log. Never console.*, which leaks into the chat.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";

const LEVELS = { debug: 0, info: 1, warn: 2, error: 3 } as const;
type Level = keyof typeof LEVELS;

export type Logger = Record<Level, (message: string, data?: Record<string, unknown>) => void>;

function minLevel(): number {
	const raw = (process.env.PI_LOG_PI_CLAUDE_SDK || process.env.PI_LOG || "info").trim().toLowerCase();
	if (raw === "off") return Number.POSITIVE_INFINITY;
	return raw in LEVELS ? LEVELS[raw as Level] : LEVELS.info;
}

function sessionFile(): string {
	const id =
		process.env.__PI_CONFIG_SESSION_ID ||
		(globalThis as { __piConfigSessionId?: string }).__piConfigSessionId ||
		process.env.PI_SESSION_ID ||
		"unknown";
	return `${id.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+$/, "_") || "_"}.log`;
}

/** A test may only write below the temp folder, never into the real home. */
function mayWrite(home: string): boolean {
	return process.env.NODE_TEST_CONTEXT === undefined || home.startsWith(tmpdir() + sep);
}

export function createLogger(name: string): Logger {
	let failed = false;
	const emit = (level: Level, message: string, data?: Record<string, unknown>) => {
		if (failed || LEVELS[level] < minLevel()) return;
		const home = homedir();
		if (!mayWrite(home)) return;
		const line = `${new Date().toISOString()} ${level} ${message}${data ? ` ${JSON.stringify(data)}` : ""}`;
		const dir = join(home, ".pi", "logs", name);
		try {
			mkdirSync(dir, { recursive: true });
			appendFileSync(join(dir, sessionFile()), `${line.replace(/\r\n|\r|\n/g, "\\n")}\n`);
		} catch (error) {
			failed = true;
			process.stderr.write(`${name} logger write failed: ${String(error)}\n`);
		}
	};
	return {
		debug: (message, data) => emit("debug", message, data),
		info: (message, data) => emit("info", message, data),
		warn: (message, data) => emit("warn", message, data),
		error: (message, data) => emit("error", message, data),
	};
}

export const log = createLogger("pi-claude-sdk");

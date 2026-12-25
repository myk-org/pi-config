import assert from "node:assert/strict";
import { it } from "node:test";
import { classifySlashText } from "../../../extensions/pidash/pidash.ts";

it("tells commands, templates and skills from normal messages that start with a slash", () => {
  const registered = new Set(["status"]);
  const commands = [
    { name: "status", source: "extension" },
    { name: "mcp", source: "extension" },
    { name: "release", source: "prompt" },
    { name: "skill:notes", source: "skill" },
  ];
  const kinds: Record<string, string> = {
    "/status": "command",
    "/Status now": "command",
    "/release minor": "prompt",
    "/skill:notes": "prompt",
    "/mcp list": "unknown",
    "/sttaus": "unknown",
    "/tmp/app.log shows an error": "text",
    "/tmp/app.log\nshows an error": "text",
    "/README.md please look": "text",
    "/data is full": "text",
    "hello /status": "text",
  };
  for (const [text, kind] of Object.entries(kinds)) assert.equal(classifySlashText(text, registered, commands, (path) => path === "/data"), kind, text);
});

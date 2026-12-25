import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { codemodeSection } from "@earendil-works/pi-codemode/discovery";
import { createCodemodeExtension } from "@earendil-works/pi-coding-agent";
import { registerStableCodemodeSection, stableCodemodeSection } from "../../../extensions/orchestrator/stable-codemode-section.js";

const LONG = "Search and read the documents of the whole team. ".repeat(60).trim();
type Server = { name: string; description?: string; pending?: boolean };
// Pi's own renderer, so a changed format fails here.
const section = (servers: Server[]) =>
  codemodeSection({ tools: [{ name: "list_models", description: "List models", inputSchema: {}, outputSchema: { type: "string" } }], namespaces: servers } as any, 0)!;

const connected: Server[] = [{ name: "mcp__docs", description: LONG }, { name: "mcp__jobs" }, { name: "mcp__wiki", description: LONG }];
const starting: Server[] = [{ name: "mcp__docs", pending: true }, { name: "mcp__jobs", pending: true }, { name: "mcp__wiki", description: LONG, pending: true }];

describe("codemode section across a reload (#2193)", () => {
  it("keeps what the model has while servers connect and after", () => {
    const sent = stableCodemodeSection(section(connected), undefined);
    assert.equal(sent, section(connected));
    assert.notEqual(section(starting), sent);
    assert.equal(stableCodemodeSection(section(starting), sent), sent);
    assert.equal(stableCodemodeSection(section([starting[0], ...connected.slice(1)]), sent), sent);
    assert.equal(stableCodemodeSection(section(connected), sent), sent);
  });

  it("never shows a server as connecting", () => {
    const first = stableCodemodeSection(section(starting), undefined);
    assert.match(section(starting), /connecting: /);
    assert.doesNotMatch(first, /connecting: /);
    assert.match(first, /^- mcp__jobs$/m);
  });

  it("sends real changes: a new server, a removed one, a new description", () => {
    const sent = section(connected);
    const added = [...connected, { name: "mcp__zoo", pending: true }];
    assert.match(stableCodemodeSection(section(added), sent), /^- mcp__zoo$/m);
    assert.doesNotMatch(stableCodemodeSection(section(connected.slice(1)), sent), /mcp__docs/);
    const oneGone = stableCodemodeSection(section(starting.slice(1)), sent);
    assert.doesNotMatch(oneGone, /mcp__docs/);
    assert.match(oneGone, /^- mcp__wiki: Search/m);
    const renamed = [connected[0], { name: "mcp__jobs", description: "Runs jobs" }, connected[2]];
    assert.match(stableCodemodeSection(section(renamed), sent), /^- mcp__jobs: Runs jobs$/m);
    assert.match(stableCodemodeSection(section([starting[0], ...renamed.slice(1)]), sent), /^- mcp__jobs: Runs jobs$/m);
  });

  it("changes what Pi's codemode extension writes after it", async () => {
    const handlers: any[] = [];
    let servers = connected;
    const pi: any = {
      on: (_event: string, fn: any) => handlers.push(fn),
      registerTool: () => {},
      getSettings: () => ({}),
      getActiveTools: () => ["codemode"],
      getAllTools: () => servers.filter(({ pending }) => !pending).map((namespace) => ({ name: `${namespace.name}__run`, exposure: "deferred", namespace })),
      getPendingNamespaces: () => servers.filter(({ pending }) => pending).map((namespace) => ({ namespace })),
    };
    registerStableCodemodeSection(pi);
    createCodemodeExtension()(pi);
    const branch: unknown[] = [];
    const prompt = async () => {
      const options = { sections: {} as Record<string, string> };
      for (const handler of handlers) await handler({ systemPromptOptions: options }, { sessionManager: { getBranch: () => branch } });
      const { codemode } = { ...options.sections };
      branch.push({ type: "message", message: { role: "system", sections: { codemode: `<codemode>\n${codemode}\n</codemode>` } } }, { type: "message", message: { role: "user" } });
      return codemode;
    };
    const first = await prompt();
    assert.match(first, /^- mcp__docs: Search and read/m);
    servers = starting;
    assert.equal(await prompt(), first);
    servers = connected;
    assert.equal(await prompt(), first);
    servers = connected.slice(1);
    assert.doesNotMatch(await prompt(), /mcp__docs/);
  });
});

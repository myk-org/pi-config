/** `auto_resume_after_limit` in a real Pi session. `codex` is scripted: no process, network or login. */
import assert from "node:assert/strict";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { createAgentSession, DefaultResourceLoader, type ExtensionAPI, initTheme, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createExtension, PROVIDER } from "../../../extensions/codex-acp/index.js";
import { type BackupFailoverConfig, registerBackupModelFailover } from "../../../extensions/providers/backup-failover.js";
import { nextAttemptAt } from "../../../extensions/providers/limit-wait.js";
import { createFakeCodex, MODELS, type Reply } from "../codex-acp/fake-codex.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const MINUTE = 60_000;
const START = 1_800_000_000_000;
const RESET = START + 60 * MINUTE;
const MAIN = "gpt-6-luna";
const BACKUP = "gpt-6-backup";
const LIMIT: Reply = { error: { codexErrorInfo: "usageLimitExceeded", message: "Try again later." } };
const LOOKUP: Reply = { tools: [{ id: "t1", name: "lookup" }] };

const savedOffline = process.env.PI_OFFLINE;
const cleanup: Array<() => void> = [];
beforeEach(() => {
  process.env.PI_OFFLINE = "1";
  initTheme();
  mock.timers.enable({ apis: ["setInterval"] });
});
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run();
  mock.timers.reset();
  if (savedOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = savedOffline;
});

async function startPi(replies: Reply[], config: Partial<BackupFailoverConfig> = {}, sessionManager?: SessionManager) {
  const codex = createFakeCodex(replies, [MODELS[0]!, { ...MODELS[0]!, id: BACKUP }]);
  codex.state.rateLimits = { limitId: "codex", primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: RESET / 1000 } };
  const cwd = makeTempDir("limit-resume-");
  const agentDir = path.join(cwd, "agent");
  const clock = { now: START };
  const settings: BackupFailoverConfig = { enabled: false, autoResume: true, backupModels: [], ...config };
  let toolRuns = 0;
  const settingsManager = SettingsManager.inMemory();
  const loader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager,
    extensionFactories: [
      createExtension({
        env: {}, argv: ["node", "pi", "--model", `${PROVIDER}/${MAIN}`], enabled: () => true,
        findCodex: () => "/fake/codex", connect: () => codex.connect, loginMarker: () => "0",
        cache: { read: () => [], write: () => {}, clear: () => {} },
      }),
      (pi: ExtensionAPI) => {
        const failover = registerBackupModelFailover(pi, { getConfig: () => settings, now: () => clock.now });
        pi.on("session_start", ({ reason }, ctx) => failover.reset({ reason, ctx }));
        pi.on("session_shutdown", () => failover.reset());
        pi.on("model_select", failover.onModelSelect);
        // Pi names a session during its first run, so this entry follows the failed answer.
        pi.on("turn_end", () => pi.setSessionName("Demo"));
        pi.registerTool({
          name: "lookup", label: "Lookup", description: "Looks something up", parameters: { type: "object", properties: {} } as any,
          execute: async () => ({ content: [{ type: "text", text: `result ${++toolRuns}` }], details: undefined }),
        });
      },
    ],
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await loader.reload();
  const manager = sessionManager ?? SessionManager.inMemory(cwd);
  const { session } = await createAgentSession({ cwd, agentDir, resourceLoader: loader, settingsManager, sessionManager: manager, noTools: "builtin" });
  cleanup.push(() => session.dispose());
  const use = async (id: string) => session.setModel(session.modelRuntime.getModel(PROVIDER, id)!);
  await use(MAIN);
  await session.bindExtensions({ mode: "tui" });
  return {
    session, manager, settings, use,
    toolRuns: () => toolRuns,
    answers: () => session.messages.flatMap((m) => (m.role === "assistant" && m.stopReason === "stop" ? [[m.model, (m.content[0] as { text: string }).text]] : [])),
    /** Lets the time pass and waits for the work this starts. */
    async passTime(to: number) {
      clock.now = to;
      mock.timers.tick(30_000);
      await new Promise((resolve) => setImmediate(resolve));
      await session.waitForIdle();
    },
  };
}

describe("with a backup model", () => {
  it("goes on in the middle of the work and returns after the reset", async () => {
    const pi = await startPi([LOOKUP, LIMIT, { text: "done" }, { text: "still limited" }, { text: "back" }], { backupModels: [`${PROVIDER}/${BACKUP}`] });
    await pi.session.prompt("Do it");
    assert.deepEqual([pi.toolRuns(), pi.answers()], [1, [[BACKUP, "done"]]], "the tool does not run again");
    await pi.passTime(RESET);
    await pi.session.prompt("More");
    await pi.passTime(RESET + 2 * MINUTE);
    await pi.session.prompt("More");
    assert.deepEqual(pi.answers().slice(1), [[BACKUP, "still limited"], [MAIN, "back"]]);
  });

  it("waits when the backup model is at its limit too", async () => {
    const pi = await startPi([LIMIT, LIMIT, { text: "done" }], { backupModels: [`${PROVIDER}/${BACKUP}`] });
    await pi.session.prompt("Do it");
    assert.equal(pi.session.model!.id, BACKUP);
    await pi.passTime(RESET + 2 * MINUTE);
    assert.deepEqual(pi.answers(), [[MAIN, "done"]]);
  });
});

describe("without a backup model", () => {
  it("continues the work once, after the reset", async () => {
    const pi = await startPi([LOOKUP, LIMIT, { text: "done" }]);
    await pi.session.prompt("Do it");
    await pi.passTime(RESET);
    assert.deepEqual(pi.answers(), []);
    await pi.passTime(RESET + 2 * MINUTE);
    await pi.passTime(RESET + 60 * MINUTE);
    assert.deepEqual([pi.toolRuns(), pi.answers()], [1, [[MAIN, "done"]]]);
  });

  it("does not continue after a new message, another model, or with the setting off", async () => {
    const changes: Array<(pi: Awaited<ReturnType<typeof startPi>>) => unknown> = [
      (pi) => pi.session.prompt("Something else"),
      (pi) => pi.use(BACKUP),
      (pi) => { pi.settings.autoResume = false; },
    ];
    for (const change of changes) {
      const pi = await startPi([LIMIT, { text: "one" }, { text: "two" }]);
      await pi.session.prompt("Do it");
      await change(pi);
      const before = pi.answers();
      await pi.passTime(RESET + 2 * MINUTE);
      assert.deepEqual(pi.answers(), before);
    }
  });

  it("still continues after the session was opened again, but not when the time has passed", async () => {
    const first = await startPi([LIMIT]);
    await first.session.prompt("Do it");
    const second = await startPi([{ text: "done" }], {}, first.manager);
    await second.passTime(RESET + 2 * MINUTE);
    assert.equal(second.answers().length, 1);

    const old = await startPi([LIMIT]);
    old.manager.appendCustomEntry("plan-limit-state", { resumeAt: START - MINUTE });
    const opened = await startPi([{ text: "unwanted" }], {}, old.manager);
    await opened.passTime(RESET);
    assert.deepEqual(opened.answers(), []);
  });

  it("does nothing with the setting off", async () => {
    const pi = await startPi([LIMIT, { text: "unwanted" }], { autoResume: false, backupModels: [`${PROVIDER}/${BACKUP}`] });
    await pi.session.prompt("Do it");
    await pi.passTime(RESET + 2 * MINUTE);
    assert.deepEqual([pi.session.model!.id, pi.answers()], [MAIN, []]);
  });
});

it("waits longer after every attempt that failed again", () => {
  const minutes = (resets: Array<number | undefined>, failures: number) => (nextAttemptAt(resets, failures, START) - START) / MINUTE;
  assert.deepEqual([minutes([RESET, RESET + MINUTE], 0), minutes([START + 1], 0), minutes([START + 1], 3)], [61, 2, 16]);
  assert.deepEqual([minutes([undefined], 0), minutes([START - 1], 1), minutes([undefined], 9)], [30, 60, 240], "the reset is unknown or already passed");
});

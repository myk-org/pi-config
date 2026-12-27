import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  cronDetailRows,
  cronStateLabel,
  formatCronSchedule,
  formatCronStatusSlot,
  formatLastRunLabel,
  formatNextRunLabel,
  resolveNextRunAt,
  toCronStatusTaskView,
} from "../../../extensions/orchestrator/cron-status-format.ts";
import { openCronStatusOverlay } from "../../../extensions/orchestrator/cron-status-ui.ts";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { fakeCommandCtx, fakeCustom, type FakeCustomFactory } from "../helpers/fake-extension-ctx.js";

function sample(overrides: Record<string, unknown> = {}) {
  return toCronStatusTaskView(
    {
      id: 1,
      description: "x",
      task: "y",
      createdAt: 0,
      ...overrides,
    } as any,
    { overlayId: "1", isLocal: true },
  );
}

describe("formatCronSchedule", () => {
  it("formats interval", () => {
    assert.equal(formatCronSchedule(sample({ intervalMs: 30000 })), "every 30s");
  });

  it("formats daily time", () => {
    assert.equal(
      formatCronSchedule(sample({ atHour: 9, atMinute: 5 })),
      "daily at 09:05",
    );
  });
});

describe("resolveNextRunAt / labels", () => {
  it("uses nextRun when set", () => {
    const now = 1_000_000;
    const task = sample({ nextRun: now + 45_000 });
    assert.equal(resolveNextRunAt(task, now), now + 45_000);
    assert.equal(formatNextRunLabel(task, now), "in 45s");
  });

  it("derives interval next from lastRun", () => {
    const now = 1_000_000;
    const lastRun = now - 10_000;
    assert.equal(
      resolveNextRunAt(sample({ intervalMs: 60_000, lastRun }), now),
      lastRun + 60_000,
    );
  });

  it("formats never for missing lastRun", () => {
    assert.equal(formatLastRunLabel(sample()), "never");
  });
});

describe("cronDetailRows", () => {
  it("adds a Model row when the task pins a model", () => {
    const rows = cronDetailRows(sample({ model: "openrouter/anthropic/claude-opus-5" }));
    assert.deepEqual(rows.filter(([label]) => label === "Model"), [
      ["Model", "openrouter/anthropic/claude-opus-5"],
    ]);
  });

  it("omits the Model row when the task inherits its model", () => {
    assert.equal(
      cronDetailRows(sample()).some(([label]) => label === "Model"),
      false,
    );
  });

  it("always renders the four base rows", () => {
    const rows = cronDetailRows(sample({ intervalMs: 60_000 }), 1_000_000).map(
      ([label]) => label,
    );
    assert.deepEqual(rows, ["Schedule", "Last run", "Next run", "Created"]);
  });
});

describe("cronStateLabel", () => {
  it("marks a paused cron", () => {
    assert.equal(cronStateLabel({ paused: true, leader: true }), "⏸ paused");
  });

  it("leaves the active text alone", () => {
    assert.equal(cronStateLabel({ paused: false }), "active");
    assert.equal(cronStateLabel({}), "active");
  });

  it("names a non-leader replica", () => {
    assert.equal(cronStateLabel({ leader: false }), "waiting for leader");
  });

  it("carries paused through the overlay view", () => {
    const view = (overrides: Record<string, unknown>) =>
      toCronStatusTaskView({ id: 1, description: "x", task: "y", createdAt: 0, ...overrides } as any, { overlayId: "1" });
    assert.equal(view({ paused: true }).paused, true);
    assert.equal(view({}).paused, undefined);
  });
});

describe("formatCronStatusSlot", () => {
  const theme = { fg: (color: string, text: string) => `<${color}>${text}</${color}>` };

  it("formats zero crons with muted styling", () => {
    assert.equal(formatCronStatusSlot([], theme), "");
  });

  it("formats active crons with muted styling", () => {
    assert.equal(formatCronStatusSlot([{}], theme), "<muted>⏰ 1 cron</muted>");
    assert.equal(formatCronStatusSlot([{}, { paused: false }], theme), "<muted>⏰ 2 crons</muted>");
  });

  it("formats paused crons with warning styling", () => {
    assert.equal(formatCronStatusSlot([{ paused: true }], theme), "<warning>⏸ 1 cron paused</warning>");
    assert.equal(formatCronStatusSlot([{ paused: true }, { paused: true }], theme), "<warning>⏸ 2 crons paused</warning>");
  });

  it("formats mixed crons with warning styling on the paused count", () => {
    assert.equal(
      formatCronStatusSlot([{}, { paused: true }, { paused: true }], theme),
      "<muted>⏰ 1 cron, </muted><warning>2 paused</warning>",
    );
  });

  it("returns plain uncolored text when theme is omitted", () => {
    assert.equal(formatCronStatusSlot([]), "");
    assert.equal(formatCronStatusSlot([{}]), "⏰ 1 cron");
    assert.equal(formatCronStatusSlot([{}, {}]), "⏰ 2 crons");
    assert.equal(formatCronStatusSlot([{ paused: true }]), "⏸ 1 cron paused");
    assert.equal(formatCronStatusSlot([{ paused: true }, { paused: true }]), "⏸ 2 crons paused");
    assert.equal(formatCronStatusSlot([{}, { paused: true }]), "⏰ 1 cron, 1 paused");
  });
});

describe("toCronStatusTaskView", () => {
  it("builds unique overlay id for list-all", () => {
    const v = toCronStatusTaskView(
      {
        id: 3,
        description: "d",
        task: "t",
        createdAt: 1,
      },
      {
        overlayId: "cron-1-abc.json:3",
        sessionLabel: "PID 1",
        isLocal: false,
        cronFile: "/tmp/cron-1-abc.json",
      },
    );
    assert.equal(v.id, "cron-1-abc.json:3");
    assert.equal(v.taskId, "cron-1-abc.json:3");
    assert.equal(v.isLocal, false);
  });
});

const typeText = (text: string): string[] => [...text];
const editField = (text: string): string[] => ["\r", ...typeText(text), "\r"];
const replaceField = (text: string): string[] => ["\r", "\x15", ...typeText(text), "\r"];
/** The last entry of the model picker: type a reference that is not in the list. */
const typeModel = (text: string): string[] => ["\r", ...typeText("type"), "\r", "\x15", ...typeText(text), "\r"];

/** Only input handling is exercised: `ctx.ui.custom` is mocked so the real OverlayListDashboard
 *  receives the keystrokes, which is where `p` lives (#1089). */
function makeCtx(keys: string[] = ["p"]) {
  const notifications: Array<{ message: string; level: string | undefined }> = [];
  const frames: string[] = [];
  const stats = { customCalls: 0 };
  // `close` is fed last so a test that presses a key the overlay ignores still closes.
  const custom = (<T,>(factory: FakeCustomFactory<T>) => {
    stats.customCalls += 1;
    return fakeCustom(factory, [...keys, "close"], {
      onKey: (_k, _d, comp) => { frames.push((comp.render?.(100) ?? []).join("\n")); },
    });
  }) satisfies ExtensionUIContext["custom"];
  const ctx = fakeCommandCtx({
    notify: (message: string, level?: "info" | "warning" | "error") => notifications.push({ message, level }),
    custom,
  });
  const models = [{ id: "claude-a", provider: "anthropic" }, { id: "gemini-2.5-flash", provider: "google" }, { id: "gemini-2.5-pro", provider: "google" }];
  (ctx as any).modelRegistry = { getAvailable: () => models };
  return { ctx, notifications, frames, stats };
}

/** One view per distinct id: the overlay row id is the scope-qualified key, so a helper that
 *  reused one overlayId would give every row the same id and make multi-select untestable. */
const row = (overrides: Record<string, unknown> = {}) => {
  const id = String(overrides.id ?? "1");
  return toCronStatusTaskView(
    { id, description: "x", task: "y", createdAt: 0, ...overrides } as any,
    { overlayId: `session:${id}` },
  );
};

describe("openCronStatusOverlay pause key (#1089)", () => {
  it("toggles the focused row", async () => {
    const { ctx, notifications } = makeCtx();
    const toggled: string[] = [];
    await openCronStatusOverlay(ctx, {
      listTasks: () => [row(), row({ id: "2" })],
      removeTask: () => true,
      togglePaused: (id) => { toggled.push(id); return { ok: true, paused: true }; },
    });
    assert.deepEqual(toggled, ["session:1"]);
    assert.deepEqual(notifications, []);
  });

  it("warns instead of showing a pause the store never accepted", async () => {
    const { ctx, notifications } = makeCtx();
    await openCronStatusOverlay(ctx, {
      listTasks: () => [row()],
      removeTask: () => true,
      togglePaused: () => ({ ok: false, paused: false }),
    });
    assert.deepEqual(notifications, [{ message: "Could not save the pause state of #session:1.", level: "warning" }]);
  });
});

describe("openCronStatusOverlay multi-select (#1087)", () => {
  const three = () => [row(), row({ id: "2" }), row({ id: "3" })];

  it("x removes exactly the selected crons and reports once", async () => {
    // Space #1, j, Space #2, j to #3 (not selected), x, y (confirm), close.
    const { ctx, notifications } = makeCtx([" ", "j", " ", "j", "x", "y"]);
    const removed: string[] = [];
    await openCronStatusOverlay(ctx, {
      listTasks: () => three().filter((r) => !removed.includes(r.id)),
      removeTask: (id) => { removed.push(id); return true; },
      togglePaused: () => ({ ok: true, paused: true }),
    });
    assert.deepEqual(removed, ["session:1", "session:2"], "the focused-but-unselected #3 is untouched");
    assert.deepEqual(notifications, [{ message: "removed 2 crons", level: "info" }]);
  });

  it("names a cron whose removal was rejected", async () => {
    const { ctx, notifications } = makeCtx([" ", "j", " ", "x", "y"]);
    await openCronStatusOverlay(ctx, {
      listTasks: three,
      removeTask: (id) => id !== "session:2",
      togglePaused: () => ({ ok: true, paused: true }),
    });
    assert.deepEqual(notifications, [
      { message: "removed 1 of 2 crons — failed: #session:2", level: "warning" },
    ]);
  });

  it("keeps removing after one removal throws", async () => {
    // A store write-lock timeout on #1 must not abandon #2 the user also selected.
    const { ctx, notifications } = makeCtx([" ", "j", " ", "x", "y"]);
    const removed: string[] = [];
    await openCronStatusOverlay(ctx, {
      listTasks: three,
      removeTask: (id) => {
        if (id === "session:1") throw new Error("store is locked");
        removed.push(id);
        return true;
      },
      togglePaused: () => ({ ok: true, paused: true }),
    });
    assert.deepEqual(removed, ["session:2"], "the throw did not abort the remaining removal");
    assert.deepEqual(notifications, [
      { message: "removed 1 of 2 crons — failed: #session:1", level: "warning" },
    ]);
  });

  it("p on a mixed selection pauses every selected cron", async () => {
    const { ctx, notifications } = makeCtx([" ", "j", " ", "p"]);
    const pressed: string[] = [];
    await openCronStatusOverlay(ctx, {
      listTasks: () => [row(), row({ id: "2", paused: true }), row({ id: "3" })],
      removeTask: () => true,
      togglePaused: (id) => { pressed.push(id); return { ok: true, paused: true }; },
    });
    // #1 was active so the group pauses; #2 is already paused, so it needs no write.
    assert.deepEqual(pressed, ["session:1"]);
    assert.deepEqual(notifications, [{ message: "paused 2 crons", level: "info" }]);
  });

  it("p on an all-paused selection resumes every selected cron", async () => {
    const { ctx, notifications } = makeCtx([" ", "j", " ", "p"]);
    const pressed: string[] = [];
    await openCronStatusOverlay(ctx, {
      listTasks: () => [row({ paused: true }), row({ id: "2", paused: true }), row({ id: "3" })],
      removeTask: () => true,
      togglePaused: (id) => { pressed.push(id); return { ok: true, paused: false }; },
    });
    assert.deepEqual(pressed, ["session:1", "session:2"]);
    assert.deepEqual(notifications, [{ message: "resumed 2 crons", level: "info" }]);
  });

  it("names a cron whose pause write failed, instead of claiming the whole group", async () => {
    const { ctx, notifications } = makeCtx([" ", "j", " ", "p"]);
    await openCronStatusOverlay(ctx, {
      listTasks: () => [row(), row({ id: "2" })],
      removeTask: () => true,
      togglePaused: (id) => ({ ok: id !== "session:1", paused: true }),
    });
    assert.deepEqual(notifications, [
      { message: "paused 1 of 2 crons — failed: #session:1", level: "warning" },
    ]);
  });

  it("renders sessionLabel on rows that define one (#1270)", async () => {
    const tasks = [
      { ...row({ id: "1", description: "with session" }), sessionLabel: "this session" },
      row({ id: "2", description: "without session" }),
    ];
    let rendered = "";
    const ctx = {
      hasUI: true,
      ui: {
        notify: () => {},
        custom: async (factory: any) => {
          const fakeTui = { terminal: { rows: 24 }, requestRender: () => {} };
          const fakeTheme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };
          const comp = factory(fakeTui, fakeTheme, {}, () => {});
          try {
            rendered = comp.render(120).join("\n");
          } finally {
            comp.dispose?.();
          }
          return undefined;
        },
      },
    } as any;

    await openCronStatusOverlay(ctx, {
      listTasks: () => tasks,
      removeTask: () => true,
      togglePaused: () => ({ ok: true, paused: true }),
    });

    const lines = rendered.split("\n");
    const withLine = lines.find((l) => l.includes("with session")) ?? "";
    const withoutLine = lines.find((l) => l.includes("without session")) ?? "";
    assert.match(withLine, /this session/);
    assert.doesNotMatch(withoutLine, /this session/);
  });

  it("does not scale listTasks() calls linearly with row count when rendering (#1270)", async () => {
    const measureCalls = async (count: number) => {
      let calls = 0;
      const tasks = Array.from({ length: count }, (_, idx) => ({
        ...row({ id: String(idx + 1), description: `task ${idx + 1}` }),
        sessionLabel: "this session",
      }));
      const ctx = {
        hasUI: true,
        ui: {
          notify: () => {},
          custom: async (factory: any) => {
            const fakeTui = { terminal: { rows: 30 }, requestRender: () => {} };
            const fakeTheme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };
            const comp = factory(fakeTui, fakeTheme, {}, () => {});
            try {
              comp.render(120);
            } finally {
              comp.dispose?.();
            }
            return undefined;
          },
        },
      } as any;
      await openCronStatusOverlay(ctx, {
        listTasks: () => { calls++; return tasks; },
        removeTask: () => true,
        togglePaused: () => ({ ok: true, paused: true }),
      });
      return calls;
    };

    const callsFor1 = await measureCalls(1);
    const callsFor10 = await measureCalls(10);
    assert.equal(callsFor10, callsFor1);
  });

  it("supports Kitty CSI-u p/x keys and preserves selection across detail view (#1391)", async () => {
    const notifications: Array<{ message: string; level: string | undefined }> = [];
    const keys = [
      "\x1b[32;129u",    // Space (select #1)
      "\x1b[106;129u",   // j (move to #2)
      "\x1b[32;129u",    // Space (select #2)
      "\r",              // Enter -> detail in-place
      "\x1b",            // Esc -> back to list
      "\x1b[1508::112u", // non-Latin base layout 'p'
      "close",
    ];
    let lastFrame = "";
    let opened = 0;
    const custom = (<T,>(factory: FakeCustomFactory<T>) => {
      opened += 1;
      return fakeCustom(factory, keys, {
        onOpen: (comp) => { lastFrame = (comp.render?.(100) ?? []).join("\n"); },
        onKey: (_k, _d, comp) => { lastFrame = (comp.render?.(100) ?? []).join("\n"); },
      });
    }) satisfies ExtensionUIContext["custom"];
    const ctx = fakeCommandCtx({
      notify: (message: string, level?: "info" | "warning" | "error") => notifications.push({ message, level }),
      custom,
    });
    const toggled: string[] = [];
    await openCronStatusOverlay(ctx, {
      listTasks: () => [row(), row({ id: "2" }), row({ id: "3" })],
      removeTask: () => true,
      togglePaused: (id) => { toggled.push(id); return { ok: true, paused: true }; },
    });
    assert.equal(opened, 1, "stays inside a single ctx.ui.custom session");
    assert.deepEqual(toggled, ["session:1", "session:2"]);
    assert.deepEqual(notifications, [{ message: "paused 2 crons", level: "info" }]);
    assert.match(lastFrame, /ℹ paused 2 crons/);
  });
});

describe("openCronStatusOverlay scope filter, persist toggle, add and edit (#1392)", () => {
  it("toggles a single focused session cron to persist on t", async () => {
    const { ctx, notifications } = makeCtx(["t"]);
    const moved: Array<[string, string]> = [];
    await openCronStatusOverlay(ctx, {
      listTasks: () => [{ ...row({ id: "1" }), isLocal: true }],
      removeTask: () => true,
      togglePaused: () => ({ ok: true, paused: false }),
      setScope: (id, scope) => {
        moved.push([id, scope]);
        return { ok: true, scope, id: `persist:1` };
      },
    });
    assert.deepEqual(moved, [["session:1", "project"]]);
    assert.match(notifications[0]?.message ?? "", /Moved #session:1 to persist/);
  });

  it("persists every selected session cron when pressing t on a mixed selection", async () => {
    const { ctx, notifications } = makeCtx([" ", "j", " ", "t"]);
    const moved: Array<[string, string]> = [];
    const tasks = [
      { ...row({ id: "1" }), id: "session:1", taskId: "session:1", isLocal: true },
      { ...row({ id: "2" }), id: "persist:2", taskId: "persist:2", isLocal: false },
    ];
    await openCronStatusOverlay(ctx, {
      listTasks: () => tasks,
      removeTask: () => true,
      togglePaused: () => ({ ok: true, paused: false }),
      setScope: (id, scope) => {
        moved.push([id, scope]);
        return { ok: true, scope, id: `persist:1` };
      },
    });
    assert.deepEqual(moved, [["session:1", "project"]]);
    assert.match(notifications[0]?.message ?? "", /persisted 2 crons/i);
  });

  it("moves every selected persisted cron to session when pressing t on all-persist selection", async () => {
    const { ctx, notifications } = makeCtx([" ", "j", " ", "t"]);
    const moved: Array<[string, string]> = [];
    const tasks = [
      { ...row({ id: "1" }), id: "persist:1", taskId: "persist:1", isLocal: false },
      { ...row({ id: "2" }), id: "persist:2", taskId: "persist:2", isLocal: false },
    ];
    await openCronStatusOverlay(ctx, {
      listTasks: () => tasks,
      removeTask: () => true,
      togglePaused: () => ({ ok: true, paused: false }),
      setScope: (id, scope) => {
        moved.push([id, scope]);
        return { ok: true, scope, id: id.replace("persist:", "session:") };
      },
    });
    assert.deepEqual(moved, [["persist:1", "session"], ["persist:2", "session"]]);
    assert.match(notifications[0]?.message ?? "", /moved to session 2 crons/i);
  });

  it("cycles all -> session -> persist scope filter on f", async () => {
    const tasks = [
      { ...row({ id: "1", description: "sess-only" }), id: "session:1", taskId: "session:1", isLocal: true },
      { ...row({ id: "2", description: "pers-only" }), id: "persist:2", taskId: "persist:2", isLocal: false },
    ];
    const renders: string[] = [];
    const ctx = {
      hasUI: true,
      ui: {
        notify: () => {},
        custom: async (factory: any) => {
          const fakeTui = { terminal: { rows: 24 }, requestRender: () => {} };
          const fakeTheme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };
          const comp = factory(fakeTui, fakeTheme, { matches: () => false }, () => {});
          try {
            renders.push(comp.render(120).join("\n"));
            comp.handleInput("f");
            renders.push(comp.render(120).join("\n"));
            comp.handleInput("f");
            renders.push(comp.render(120).join("\n"));
          } finally {
            comp.dispose?.();
          }
          return null;
        },
      },
    } as any;
    await openCronStatusOverlay(ctx, {
      listTasks: () => tasks,
      removeTask: () => true,
      togglePaused: () => ({ ok: true, paused: false }),
    });
    assert.match(renders[0], /sess-only/);
    assert.match(renders[0], /pers-only/);
    assert.match(renders[1], /sess-only/);
    assert.doesNotMatch(renders[1], /pers-only/);
    assert.doesNotMatch(renders[2], /sess-only/);
    assert.match(renders[2], /pers-only/);
  });

  it("adds a new cron via n dialog", async () => {
    const added: any[] = [];
    const { ctx, stats } = makeCtx([
      "n",
      ...editField("Check CI"),                     // 0: task
      "j", ...editField("10m"),                     // 1: schedule
      "j", ...editField("CI watch"),                // 2: description
      "j", " ",                                     // 3: scope (session -> project)
      "j", "\r", ..."google", "\r", ..."flash", "\r", // 4: provider, then model
      "j", ...editField("list-prs"),                // 5: command
      "\x13",                                       // Ctrl+S Explicit Save
    ]);
    await openCronStatusOverlay(ctx, {
      listTasks: () => [],
      removeTask: () => true,
      togglePaused: () => ({ ok: true, paused: false }),
      addTask: (input) => {
        added.push(input);
        return { ok: true, id: "persist:new-1" };
      },
    });
    assert.equal(stats.customCalls, 1);
    assert.deepEqual(added, [
      {
        scope: "project",
        task: "Check CI",
        description: "CI watch",
        model: "google/gemini-2.5-flash",
        precheck: "list-prs",
        interval_seconds: 600,
      },
    ]);
  });

  it("edits the focused cron via e dialog", async () => {
    const edited: Array<[string, any]> = [];
    const existing = {
      ...row({ id: "1", description: "Old desc", task: "Old prompt", intervalMs: 60_000, model: "google/gemini-2.5-flash" }),
      isLocal: true,
    };
    const { ctx, stats } = makeCtx([
      "e",
      ...replaceField("Updated prompt"),    // 0: task
      "j", ...replaceField("15m"),          // 1: schedule
      "j", ...replaceField("Updated desc"), // 2: description
      "j",                                  // 3: scope (skip)
      "j", "\r", ..."default", "\r",        // 4: model (back to the default)
      "j", ...replaceField("list-prs"),     // 5: command
      "\x13",                               // Ctrl+S Explicit Save
    ]);
    await openCronStatusOverlay(ctx, {
      listTasks: () => [existing],
      removeTask: () => true,
      togglePaused: () => ({ ok: true, paused: false }),
      editTask: (id, patch) => {
        edited.push([id, patch]);
        return { ok: true, id };
      },
    });
    assert.equal(stats.customCalls, 1);
    assert.deepEqual(edited, [
      [
        "session:1",
        {
          description: "Updated desc",
          task: "Updated prompt",
          interval_seconds: 900,
          model: "",
          precheck: "list-prs",
        },
      ],
    ]);
  });

  it("appends typed text to the end of a prefilled Edit field", async () => {
    const edited: Array<[string, any]> = [];
    const existing = {
      ...row({ id: "1", description: "Old desc", task: "Old prompt", intervalMs: 60_000 }),
      isLocal: true,
    };
    const { ctx, stats } = makeCtx([
      "e",
      "j", "j",             // 0: task -> 1: schedule -> 2: description
      ...editField(" v2"),  // append without clearing — verifies Input.setValue cursor at end
      "\x13",
    ]);
    await openCronStatusOverlay(ctx, {
      listTasks: () => [existing],
      removeTask: () => true,
      togglePaused: () => ({ ok: true, paused: false }),
      editTask: (id, patch) => {
        edited.push([id, patch]);
        return { ok: true, id };
      },
    });
    assert.equal(stats.customCalls, 1);
    assert.deepEqual(edited, [["session:1", { description: "Old desc v2" }]]);
  });

  it("keeps Add form open with inline error when addTask fails", async () => {
    const added: any[] = [];
    const keys = [
      "n",
      ...editField("Check CI"),                     // 0: task
      "j", ...editField("10m"),                     // 1: schedule
      "j", ...editField("CI watch"),                // 2: description
      "j", " ",                                     // 3: scope (session -> project)
      "j", ...typeModel("bad/model"),               // 4: model
      "\x13",                                       // first Ctrl+S -> addTask fails
      ...typeModel("google/gemini-2.5-flash"),      // fix model while drafts stay intact
      "\x13",                                       // second Ctrl+S -> succeeds
    ];
    const firstSaveIdx = keys.indexOf("\x13");
    const { ctx, frames, notifications, stats } = makeCtx(keys);
    await openCronStatusOverlay(ctx, {
      listTasks: () => [],
      removeTask: () => true,
      togglePaused: () => ({ ok: true, paused: false }),
      addTask: (input) => {
        added.push(input);
        if (input.model === "bad/model") {
          return { ok: false, error: "unknown model" };
        }
        return { ok: true, id: "persist:new-1" };
      },
    });
    assert.equal(stats.customCalls, 1);
    assert.match(frames[firstSaveIdx + 1], /Could not create cron: unknown model/);
    assert.deepEqual(added, [
      {
        scope: "project",
        task: "Check CI",
        description: "CI watch",
        model: "bad/model",
        interval_seconds: 600,
      },
      {
        scope: "project",
        task: "Check CI",
        description: "CI watch",
        model: "google/gemini-2.5-flash",
        interval_seconds: 600,
      },
    ]);
    assert.deepEqual(notifications.at(-1), { message: "Created cron persist:new-1.", level: "info" });
  });

  it("keeps Edit form open with inline error when editTask fails", async () => {
    const edited: Array<[string, any]> = [];
    const existing = {
      ...row({ id: "1", description: "Old desc", task: "Old prompt", intervalMs: 60_000, model: "google/gemini-2.5-flash" }),
      isLocal: true,
    };
    const keys = [
      "e",
      "j", "j", "j", "j",                           // 4: model
      ...typeModel("bad/model"),
      "\x13",                                       // first Ctrl+S -> editTask fails
      ...typeModel("anthropic/claude-sonnet-4-5"),
      "\x13",                                       // second Ctrl+S -> succeeds
    ];
    const firstSaveIdx = keys.indexOf("\x13");
    const { ctx, frames, notifications, stats } = makeCtx(keys);
    await openCronStatusOverlay(ctx, {
      listTasks: () => [existing],
      removeTask: () => true,
      togglePaused: () => ({ ok: true, paused: false }),
      editTask: (id, patch) => {
        edited.push([id, patch]);
        if (patch.model === "bad/model") {
          return { ok: false, error: "unknown model" };
        }
        return { ok: true, id };
      },
    });
    assert.equal(stats.customCalls, 1);
    assert.match(frames[firstSaveIdx + 1], /Could not update cron: unknown model/);
    assert.deepEqual(edited, [
      ["session:1", { model: "bad/model" }],
      ["session:1", { model: "anthropic/claude-sonnet-4-5" }],
    ]);
    assert.deepEqual(notifications.at(-1), { message: "Updated cron session:1.", level: "info" });
  });

  it("keeps the model when the picker is confirmed or left without a choice", async () => {
    for (const [model, keys] of [
      ["google/gemini-2.5-pro", ["\r", "\r", "\r"]], // provider, then model
      ["gemini-2.5-pro", ["\r", "\r"]],              // a bare id has no provider to open
      ["google/gemini-2.5-pro", ["\r", "\r", "\x1b", "\x1b"]],
    ] as const) {
      const existing = { ...row({ id: "1", intervalMs: 60_000, model }), isLocal: true };
      const { ctx } = makeCtx(["e", "j", "j", "j", "j", ...keys, "\x13"]);
      let edits = 0;
      await openCronStatusOverlay(ctx, {
        listTasks: () => [existing],
        removeTask: () => true,
        togglePaused: () => ({ ok: true, paused: false }),
        editTask: (id) => { edits += 1; return { ok: true, id }; },
      });
      assert.equal(edits, 0, `${model} ${JSON.stringify(keys)}`);
    }
  });

  it("changes cron scope via the Edit form Scope selector", async () => {
    const edited: Array<[string, any]> = [];
    const scopeCalls: Array<[string, string]> = [];
    const existing = {
      ...row({ id: "1", description: "Old desc", task: "Old prompt", intervalMs: 60_000 }),
      isLocal: true,
    };
    const { ctx, notifications, stats } = makeCtx([
      "e",
      "j", "j", "j", // 3: scope
      " ",           // session -> project
      "\x13",
    ]);
    await openCronStatusOverlay(ctx, {
      listTasks: () => [existing],
      removeTask: () => true,
      togglePaused: () => ({ ok: true, paused: false }),
      editTask: (id, patch) => {
        edited.push([id, patch]);
        return { ok: true, id };
      },
      setScope: (id, scope) => {
        scopeCalls.push([id, scope]);
        return { ok: true, scope, id: "persist:1" };
      },
    });
    assert.equal(stats.customCalls, 1);
    assert.deepEqual(edited, []);
    assert.deepEqual(scopeCalls, [["session:1", "project"]]);
    assert.deepEqual(notifications, [{ message: "Updated cron persist:1.", level: "info" }]);
  });

  it("retains saved field baseline when setScope fails after editTask succeeds", async () => {
    const edited: Array<[string, any]> = [];
    const scopeCalls: Array<[string, string]> = [];
    const existing = {
      ...row({ id: "1", description: "Old desc", task: "Old prompt", intervalMs: 60_000 }),
      isLocal: true,
    };
    const keys = [
      "e",
      "j", "j", ...replaceField("New desc"), // 2: description
      "j", " ",                              // 3: scope (session -> project)
      "\x13",                                // first Ctrl+S: editTask succeeds, setScope fails
      "\x13",                                // second Ctrl+S: retries only setScope with returned id
    ];
    const firstSaveIdx = keys.indexOf("\x13");
    const { ctx, frames, notifications, stats } = makeCtx(keys);
    let failScopeOnce = true;
    await openCronStatusOverlay(ctx, {
      listTasks: () => [existing],
      removeTask: () => true,
      togglePaused: () => ({ ok: true, paused: false }),
      editTask: (id, patch) => {
        edited.push([id, patch]);
        return { ok: true, id: "session:1-rev2" };
      },
      setScope: (id, scope) => {
        scopeCalls.push([id, scope]);
        if (failScopeOnce) {
          failScopeOnce = false;
          return { ok: false, scope: "session", id, error: "disk full" };
        }
        return { ok: true, scope, id: "persist:1-rev2" };
      },
    });
    assert.equal(stats.customCalls, 1);
    assert.match(frames[firstSaveIdx + 1], /Could not update cron scope: disk full/);
    assert.deepEqual(edited, [["session:1", { description: "New desc" }]]);
    assert.deepEqual(scopeCalls, [
      ["session:1-rev2", "project"],
      ["session:1-rev2", "project"],
    ]);
    assert.deepEqual(notifications.at(-1), { message: "Updated cron persist:1-rev2.", level: "info" });
  });

  it("validates add form fields in-place before creating the cron", async () => {
    const added: any[] = [];
    const addedCountBeforeFix: number[] = [];
    const keys = [
      "n",
      "\x13",                               // Ctrl+S with empty prompt & schedule
      ...editField("Check CI"),             // fix field 0 (task)
      "j", ...editField("not-a-schedule"),  // field 1 (schedule) = invalid
      "\x13",                               // Ctrl+S with invalid schedule
      ...replaceField("10m"),               // fix field 1 (focus stays on first invalid field)
      "\x13",                               // Ctrl+S -> valid save
    ];
    const firstSaveIdx = 1;
    const secondSaveIdx = keys.indexOf("\x13", firstSaveIdx + 1);
    const frames: string[] = [];
    let customCalls = 0;
    const ctx = fakeCommandCtx({
      notify: () => {},
      custom: (<T,>(factory: FakeCustomFactory<T>) => {
        customCalls += 1;
        return fakeCustom(factory, [...keys, "close"], {
          onKey: (_k, delivered, comp) => {
            frames.push((comp.render?.(100) ?? []).join("\n"));
            if (delivered === firstSaveIdx + 1 || delivered === secondSaveIdx + 1) {
              addedCountBeforeFix.push(added.length);
            }
          },
        });
      }) satisfies ExtensionUIContext["custom"],
    });
    await openCronStatusOverlay(ctx, {
      listTasks: () => [],
      removeTask: () => true,
      togglePaused: () => ({ ok: true, paused: false }),
      addTask: (input) => {
        added.push(input);
        return { ok: true, id: "session:new-1" };
      },
    });
    assert.equal(customCalls, 1);
    assert.deepEqual(addedCountBeforeFix, [0, 0], "addTask not called while form is invalid");
    assert.match(frames[firstSaveIdx + 1], /⚠/, "renders warning for empty prompt");
    assert.match(frames[secondSaveIdx + 1], /⚠/, "renders warning for invalid schedule");
    assert.deepEqual(added, [
      {
        scope: "session",
        task: "Check CI",
        description: undefined,
        model: undefined,
        interval_seconds: 600,
      },
    ]);
  });

  it("discards add form on Esc without calling addTask", async () => {
    const added: any[] = [];
    const { ctx, frames, stats } = makeCtx([
      "n",
      ...editField("Check CI"),
      "j", ...editField("10m"),
      "\x1b",
    ]);
    await openCronStatusOverlay(ctx, {
      listTasks: () => [row({ id: "1", description: "existing cron" })],
      removeTask: () => true,
      togglePaused: () => ({ ok: true, paused: false }),
      addTask: (input) => {
        added.push(input);
        return { ok: true, id: "session:new-1" };
      },
    });
    assert.equal(stats.customCalls, 1);
    assert.deepEqual(added, []);
    assert.match(frames.at(-1) ?? "", /existing cron/, "returned to list after Esc discard");
  });

  it("sends only the changed field patch on single-field edit", async () => {
    const edited: Array<[string, any]> = [];
    const existing = {
      ...row({ id: "1", description: "Keep desc", task: "Keep prompt", intervalMs: 60_000, model: "google/gemini-2.5-flash" }),
      isLocal: true,
    };
    const { ctx, stats } = makeCtx([
      "e",
      "j", ...replaceField("15m"), // navigate directly to Schedule (field 1)
      "\x13",
    ]);
    await openCronStatusOverlay(ctx, {
      listTasks: () => [existing],
      removeTask: () => true,
      togglePaused: () => ({ ok: true, paused: false }),
      editTask: (id, patch) => {
        edited.push([id, patch]);
        return { ok: true, id };
      },
    });
    assert.equal(stats.customCalls, 1);
    assert.deepEqual(edited, [["session:1", { interval_seconds: 900 }]]);
  });

  it("does not call editTask on Esc discard or unchanged Ctrl+S", async () => {
    const existing = {
      ...row({ id: "1", description: "Old desc", task: "Old prompt", intervalMs: 60_000 }),
      isLocal: true,
    };
    const cases: Array<[string, string[]]> = [
      ["Esc discard", ["e", ...replaceField("Draft change"), "\x1b"]],
      ["unchanged Ctrl+S no-op", ["e", "\x13"]],
    ];
    for (const [label, keys] of cases) {
      const edited: Array<[string, any]> = [];
      const { ctx, stats } = makeCtx(keys);
      await openCronStatusOverlay(ctx, {
        listTasks: () => [existing],
        removeTask: () => true,
        togglePaused: () => ({ ok: true, paused: false }),
        editTask: (id, patch) => {
          edited.push([id, patch]);
          return { ok: true, id };
        },
      });
      assert.equal(stats.customCalls, 1, label);
      assert.deepEqual(edited, [], label);
    }
  });

  it("cancels single cron deletion on n or Esc without removing", async () => {
    const removed: string[] = [];
    const { ctx, notifications, stats } = makeCtx([
      "x", "n",    // cancel via n
      "x", "\x1b", // cancel via Esc
    ]);
    await openCronStatusOverlay(ctx, {
      listTasks: () => [row({ id: "1", description: "target" }), row({ id: "2" })],
      removeTask: (id) => {
        removed.push(id);
        return true;
      },
      togglePaused: () => ({ ok: true, paused: false }),
    });
    assert.equal(stats.customCalls, 1);
    assert.deepEqual(removed, []);
    assert.deepEqual(notifications, []);
  });

  it("confirms single cron deletion in-overlay on y", async () => {
    const removed: string[] = [];
    const { ctx, notifications, stats } = makeCtx(["x", "y"]);
    await openCronStatusOverlay(ctx, {
      listTasks: () => [row({ id: "1", description: "target" }), row({ id: "2" })].filter((r) => !removed.includes(r.id)),
      removeTask: (id) => {
        removed.push(id);
        return true;
      },
      togglePaused: () => ({ ok: true, paused: false }),
    });
    assert.equal(stats.customCalls, 1);
    assert.deepEqual(removed, ["session:1"]);
    assert.deepEqual(notifications, [{ message: "Removed cron #session:1.", level: "info" }]);
  });

  it("does not call removeTask when bulk cron deletion is cancelled on Esc", async () => {
    const removed: string[] = [];
    const { ctx, stats } = makeCtx([" ", "j", " ", "x", "\x1b"]);
    await openCronStatusOverlay(ctx, {
      listTasks: () => [row({ id: "1" }), row({ id: "2" }), row({ id: "3" })],
      removeTask: (id) => {
        removed.push(id);
        return true;
      },
      togglePaused: () => ({ ok: true, paused: false }),
    });
    assert.equal(stats.customCalls, 1);
    assert.deepEqual(removed, []);
  });

  it("preserves multi-selection when bulk cron deletion is cancelled on Esc", async () => {
    const { ctx, frames, stats } = makeCtx([" ", "j", " ", "x", "\x1b"]);
    await openCronStatusOverlay(ctx, {
      listTasks: () => [row({ id: "1" }), row({ id: "2" }), row({ id: "3" })],
      removeTask: () => true,
      togglePaused: () => ({ ok: true, paused: false }),
    });
    assert.equal(stats.customCalls, 1);
    assert.match(frames.at(-1) ?? "", /2 selected/, "bulk cancel preserves selection on list");
  });

  it("cancels cron deletion from detail view on Esc returning to detail", async () => {
    const removed: string[] = [];
    const { ctx, frames, stats } = makeCtx(["\r", "x", "\x1b", "\x1b"]);
    await openCronStatusOverlay(ctx, {
      listTasks: () => [row({ id: "1", description: "target", task: "Check CI", intervalMs: 60_000 })],
      removeTask: (id) => {
        removed.push(id);
        return true;
      },
      togglePaused: () => ({ ok: true, paused: false }),
    });
    assert.equal(stats.customCalls, 1);
    assert.deepEqual(removed, []);
    assert.match(frames[3], /Esc back/, "first Esc returns from confirm to detail view");
    assert.match(frames[3], /Check CI/, "detail view body stays visible");
    assert.match(frames[4], /Esc close/, "second Esc returns from detail view to list");
  });

  it("confirms cron deletion from detail view on y returning to list", async () => {
    const removed: string[] = [];
    const { ctx, frames, notifications, stats } = makeCtx(["\r", "x", "y"]);
    await openCronStatusOverlay(ctx, {
      listTasks: () =>
        [
          row({ id: "1", description: "target", task: "Check CI", intervalMs: 60_000 }),
          row({ id: "2", description: "survivor", task: "Keep running", intervalMs: 60_000 }),
        ].filter((r) => !removed.includes(r.id)),
      removeTask: (id) => {
        removed.push(id);
        return true;
      },
      togglePaused: () => ({ ok: true, paused: false }),
    });
    assert.equal(stats.customCalls, 1);
    assert.deepEqual(removed, ["session:1"]);
    assert.deepEqual(notifications, [{ message: "Removed cron #session:1.", level: "info" }]);
    assert.match(frames.at(-1) ?? "", /Removed cron #session:1\./);
    assert.match(frames.at(-1) ?? "", /survivor/);
    assert.match(frames.at(-1) ?? "", /Esc close/);
  });
});

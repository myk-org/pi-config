/**
 * Command registration must be idempotent.
 *
 * A restart that reissues command ids makes a Discord client answer "This
 * command is outdated" when the user taps a cached command (live report), so
 * the comparison has to ignore everything Discord echoes back that we did not
 * set — and still notice a real change.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DISCORD_AUTOCOMPLETE_LIMIT,
  compareCommandPayloads,
  filterModelChoices,
} from "../../../extensions/pidash/discord-commands.ts";

const desired = [
  { name: "status", description: "Show status", type: 1, contexts: [0, 1, 2], integration_types: [0, 1] },
  {
    name: "watch",
    description: "Watch a session",
    type: 1,
    contexts: [0, 1, 2],
    integration_types: [0, 1],
    options: [{ type: 3, name: "session", description: "Session to watch", required: true, autocomplete: true }],
  },
];

/** What Discord reports: our payload plus its own bookkeeping. */
const echoed = [
  {
    id: "1", application_id: "a", version: "9", name: "status", description: "Show status", type: 1,
    contexts: [0, 1, 2], integration_types: [0, 1], dm_permission: false, nsfw: false,
    name_localizations: null, description_localizations: null, options: [],
  },
  {
    id: "2", application_id: "a", version: "9", name: "watch", description: "Watch a session", type: 1,
    contexts: [0, 1, 2], integration_types: [0, 1], dm_permission: false, nsfw: false,
    name_localizations: null, description_localizations: null,
    options: [{
      type: 3, name: "session", description: "Session to watch", required: true, autocomplete: true,
      min_length: null, max_length: null, choices: [], options: [], name_localizations: null,
    }],
  },
];

describe("command payload comparison", () => {
  it("treats Discord's echo fields as no change", () => {
    const result = compareCommandPayloads(echoed, desired);
    assert.equal(result.changed, false, `unexpected diff in ${result.differing.join(", ")}`);
    assert.deepEqual(result.differing, []);
  });

  it("detects a new option on an existing command", () => {
    const changed = [desired[0], {
      ...desired[1],
      options: [{ type: 3, name: "session", description: "Session to watch", required: true, autocomplete: true },
                { type: 3, name: "mode", description: "extra", required: false }],
    }];
    assert.equal(compareCommandPayloads(echoed, changed).changed, true);
  });
});

describe("guild scope fields", () => {
  // Discord returns contexts/integration_types as null for guild commands while
  // still honouring them from the application registration. Comparing them per
  // guild made every restart look changed and reissued command ids.
  const guildLive = desired.map((command: any) => ({ ...command, id: "1", contexts: null, integration_types: null }));

  it("ignores registration fields for a guild scope", () => {
    const result = compareCommandPayloads(guildLive, desired);
    assert.equal(result.changed, false, `unexpected diff in ${result.differing.join(", ")}`);
  });
});

describe("filterModelChoices (#1826)", () => {
  it("caps autocomplete results at Discord's 25-choice limit and deduplicates values", () => {
    const models = [
      { id: "m-0", provider: "p" },
      { id: "m-0", provider: "p" },
      ...Array.from({ length: 40 }, (_, i) => ({ id: `m-${i + 1}`, provider: "p" })),
    ];
    const choices = filterModelChoices(models, "");
    assert.equal(choices.length, DISCORD_AUTOCOMPLETE_LIMIT);
    assert.equal(new Set(choices.map((c) => c.value)).size, DISCORD_AUTOCOMPLETE_LIMIT);
  });
});

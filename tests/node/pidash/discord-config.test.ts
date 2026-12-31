import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseEnvFile, resolveDiscordConfig } from "../../../extensions/pidash/discord-config.ts";

describe("discord-config guild channel settings", () => {
  const baseEnv = {
    HOME: "/tmp/pi-home",
    DISCORD_BOT_TOKEN: "bot-token",
    DISCORD_ALLOWED_USERS: "111,222",
    DISCORD_GUILD_ID: "999888777",
  };

  it("fails closed when DISCORD_GUILD_ID is missing or blank", () => {
    for (const guildId of [undefined, "", "   "]) {
      const res = resolveDiscordConfig({
        HOME: "/tmp/pi-home",
        DISCORD_BOT_TOKEN: "bot-token",
        DISCORD_ALLOWED_USERS: "111,222",
        ...(guildId !== undefined ? { DISCORD_GUILD_ID: guildId } : {}),
      });
      assert.equal(res.ok, false);
      if (res.ok) continue;
      assert.equal(res.reason, "DISCORD_GUILD_ID is required — dedicated Discord server mode only");
    }
  });

  it("falls back safely to archive when DISCORD_CHANNEL_CLEANUP is invalid", () => {
    const res = resolveDiscordConfig({
      ...baseEnv,
      DISCORD_GUILD_ID: "999888777",
      DISCORD_CHANNEL_CLEANUP: "archived",
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.config.channelCleanup, "archive");
  });

  it("fails closed when DISCORD_ALLOWED_USERS is empty even in guild mode", () => {
    const res = resolveDiscordConfig({
      HOME: "/tmp/pi-home",
      DISCORD_BOT_TOKEN: "bot-token",
      DISCORD_GUILD_ID: "999888777",
    });
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.match(res.reason, /DISCORD_ALLOWED_USERS/);
  });

  it("does not enable voice STT from ambient OPENAI_API_KEY or GEMINI_API_KEY", () => {
    const res = resolveDiscordConfig({
      ...baseEnv,
      OPENAI_API_KEY: "ambient-openai", // pragma: allowlist secret
      GEMINI_API_KEY: "ambient-gemini", // pragma: allowlist secret
      GOOGLE_API_KEY: "ambient-google", // pragma: allowlist secret
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.config.voiceStt.backend, null);
    assert.equal(res.config.voiceStt.model, null);
  });

  it("expands explicit ${VAR} references in parseEnvFile from sourceEnv", () => {
    const parsed = parseEnvFile(
      "DISCORD_VOICE_STT_PROVIDER=gemini\nDISCORD_VOICE_STT_API_KEY=${GEMINI_API_KEY}\n",
      { GEMINI_API_KEY: "dummy-from-os-env" }, // pragma: allowlist secret
    );
    assert.equal(parsed.DISCORD_VOICE_STT_API_KEY, "dummy-from-os-env");
  });

  it("does not recursively expand ${VAR} values in parseEnvFile", () => {
    const parsed = parseEnvFile(
      "DISCORD_VOICE_STT_API_KEY=${FIRST_REF}\n",
      {
        FIRST_REF: "${SECOND_REF}",
        SECOND_REF: "must-not-expand-recursively", // pragma: allowlist secret
      },
    );
    assert.equal(parsed.DISCORD_VOICE_STT_API_KEY, "${SECOND_REF}");
  });
});

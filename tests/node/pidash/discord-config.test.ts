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

  it("defaults optional guild settings to null and cleanup mode to delete when unset", () => {
    const res = resolveDiscordConfig(baseEnv);
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.config.guildId, "999888777");
    assert.equal(res.config.categoryId, null);
    assert.equal(res.config.archiveCategoryId, null);
    assert.equal(res.config.askChannelId, null);
    assert.equal(res.config.prChannelId, null);
    assert.equal(res.config.prAlertsEnabled, true);
    assert.equal(res.config.channelCleanup, "delete");
    assert.equal("forumChannelId" in res.config, false);
  });

  it("enables prAlertsEnabled by default in guild mode", () => {
    const res = resolveDiscordConfig({
      ...baseEnv,
      DISCORD_GUILD_ID: "999888777",
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.config.prAlertsEnabled, true);
    assert.equal(res.config.prChannelId, null);
  });

  it("disables prAlertsEnabled when DISCORD_PR_ALERTS is 0", () => {
    const res = resolveDiscordConfig({
      ...baseEnv,
      DISCORD_GUILD_ID: "999888777",
      DISCORD_PR_ALERTS: "0",
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.config.prAlertsEnabled, false);
  });

  it("disables prAlertsEnabled when DISCORD_PR_ALERTS is false", () => {
    const res = resolveDiscordConfig({
      ...baseEnv,
      DISCORD_GUILD_ID: "999888777",
      DISCORD_PR_ALERTS: " false ",
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.config.prAlertsEnabled, false);
  });

  it("parses explicit DISCORD_PR_CHANNEL_ID override", () => {
    const res = resolveDiscordConfig({
      ...baseEnv,
      DISCORD_GUILD_ID: "999888777",
      DISCORD_PR_CHANNEL_ID: " 555666777 ",
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.config.prChannelId, "555666777");
  });

  it("parses explicit DISCORD_ASK_CHANNEL_ID override", () => {
    const res = resolveDiscordConfig({
      ...baseEnv,
      DISCORD_GUILD_ID: "999888777",
      DISCORD_ASK_CHANNEL_ID: " 444333222 ",
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.config.askChannelId, "444333222");
  });

  it("parses DISCORD_GUILD_ID, DISCORD_CATEGORY_ID, DISCORD_ARCHIVE_CATEGORY_ID, and cleanup modes", () => {
    for (const cleanup of ["archive", "delete", "keep"] as const) {
      const res = resolveDiscordConfig({
        ...baseEnv,
        DISCORD_GUILD_ID: " 999888777 ",
        DISCORD_CATEGORY_ID: " 123456 ",
        DISCORD_ARCHIVE_CATEGORY_ID: " 654321 ",
        DISCORD_CHANNEL_CLEANUP: ` ${cleanup.toUpperCase()} `,
      });
      assert.equal(res.ok, true);
      if (!res.ok) return;
      assert.equal(res.config.guildId, "999888777");
      assert.equal(res.config.categoryId, "123456");
      assert.equal(res.config.archiveCategoryId, "654321");
      assert.equal(res.config.channelCleanup, cleanup);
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

  it("parses guild env vars cleanly from discord.env body", () => {
    const parsed = parseEnvFile([
      "# Dedicated server mode",
      "DISCORD_BOT_TOKEN=tok-123",
      "DISCORD_ALLOWED_USERS=1001,1002",
      "DISCORD_GUILD_ID=555",
      "DISCORD_CATEGORY_ID=666",
      "DISCORD_ARCHIVE_CATEGORY_ID=777",
      "DISCORD_CHANNEL_CLEANUP=delete",
    ].join("\n"));
    assert.equal(parsed.DISCORD_GUILD_ID, "555");
    assert.equal(parsed.DISCORD_CATEGORY_ID, "666");
    assert.equal(parsed.DISCORD_ARCHIVE_CATEGORY_ID, "777");
    assert.equal(parsed.DISCORD_CHANNEL_CLEANUP, "delete");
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

  it("resolves Gemini voice STT config from explicit DISCORD_VOICE_STT_* variables", () => {
    const res = resolveDiscordConfig({
      ...baseEnv,
      DISCORD_VOICE_STT_PROVIDER: "gemini",
      DISCORD_VOICE_STT_API_KEY: "dummy-gemini-config-key", // pragma: allowlist secret
      DISCORD_VOICE_STT_MODEL: "gemini-2.5-flash",
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.config.voiceStt.backend, "gemini");
    assert.equal(res.config.voiceStt.model, "gemini-2.5-flash");
  });

  it("expands explicit ${VAR} references in parseEnvFile from sourceEnv", () => {
    const parsed = parseEnvFile(
      "DISCORD_VOICE_STT_PROVIDER=gemini\nDISCORD_VOICE_STT_API_KEY=${GEMINI_API_KEY}\n",
      { GEMINI_API_KEY: "dummy-from-os-env" }, // pragma: allowlist secret
    );
    assert.equal(parsed.DISCORD_VOICE_STT_API_KEY, "dummy-from-os-env");
  });

  it("expands unset ${MISSING_VAR} references to empty string so config fails closed", () => {
    const parsed = parseEnvFile(
      "DISCORD_VOICE_STT_PROVIDER=gemini\nDISCORD_VOICE_STT_API_KEY=${MISSING_VAR}\n",
      {},
    );
    assert.equal(parsed.DISCORD_VOICE_STT_API_KEY, "");
    const res = resolveDiscordConfig({ ...baseEnv, ...parsed });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.config.voiceStt.backend, null);
    assert.match(res.config.voiceStt.configError ?? "", /DISCORD_VOICE_STT_API_KEY/);
  });

  it("leaves bare $dollar tokens untouched in parseEnvFile", () => {
    const parsed = parseEnvFile(
      "DISCORD_BOT_TOKEN=tok$dollar$value\n",
      { dollar: "should-not-replace" },
    );
    assert.equal(parsed.DISCORD_BOT_TOKEN, "tok$dollar$value");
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

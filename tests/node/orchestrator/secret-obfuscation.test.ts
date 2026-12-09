/**
 * Unit tests for reversible secret obfuscation (issue #1413).
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import { clearSettingsCache, SETTINGS_KEYS } from "../../../extensions/orchestrator/project-settings.js";
import {
  clearDynamicSecretStore,
  createSecretVault,
  MIN_SECRET_LENGTH,
  registerSecretObfuscation,
} from "../../../extensions/orchestrator/secret-obfuscation.js";
import type { Logger } from "../../../extensions/shared/logger.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

type Handler = (...args: any[]) => any;

function createFakeLogger(): Logger {
  return {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    isDebugEnabled: () => true,
  };
}

function createHarness(opts?: { env?: NodeJS.ProcessEnv; homeDir?: string; logger?: Logger }) {
  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(event: string, handler: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
  } as any;

  const { getVault } = registerSecretObfuscation(pi, {
    env: opts?.env,
    homeDir: opts?.homeDir,
    log: opts?.logger,
  });

  async function emit(event: string, payload: any, ctx: any) {
    let last: any;
    for (const h of handlers.get(event) ?? []) {
      const res = await h(payload, ctx);
      if (res !== undefined) last = res;
    }
    return last;
  }

  return { emit, getVault };
}

/** Build synthetic credential-shaped strings at runtime so secret scanners never see literals. */
function makeUrlWithCred(scheme: string, user: string, pass: string, hostPath: string): string {
  return `${scheme}://${user}:${pass}@${hostPath}`;
}

const tempDirs: string[] = [];
function trackTempDir(prefix: string): string {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearDynamicSecretStore();
  clearSettingsCache();
  delete process.env.PI_SECRET_OBFUSCATION;
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("secret_obfuscation settings schema (#1413)", () => {
  it("declares secret_obfuscation bool setting under Security", () => {
    const def = SETTINGS_KEYS.secret_obfuscation;
    assert.ok(def);
    assert.equal(def.type, "bool");
    assert.equal(def.default, false);
    assert.equal(def.env, "PI_SECRET_OBFUSCATION");
    assert.equal(def.group, "Security");
  });
});

describe("SecretVault collection & redaction (#1413)", () => {
  it("collects secret env vars (>=8 chars, longest-first) while excluding identity, askpass, and socket vars", () => {
    assert.equal(MIN_SECRET_LENGTH, 8);

    const ghVal = ["gh", "val", "unit", "12345"].join("_");
    const exactEight = ["1234", "5678"].join("");
    const shortTok = ["base", "item", "1234"].join("_");
    const longTok = [shortTok, "extended", "9999"].join("_");
    const credVal = ["gcp", "cred", "val", "998877"].join("_");
    const vault = createSecretVault({
      loadConfigFiles: false,
      log: createFakeLogger(),
      env: {
        GITHUB_TOKEN: ghVal,
        SHORT_KEY: "1234567",
        EXACT_8_PASS: exactEight,
        SHORT_TOKEN: shortTok,
        LONG_TOKEN: longTok,
        GCP_CREDENTIALS: credVal,
        NORMAL_VAR: "plain-non-sensitive-value",
        SSH_AUTH_SOCK: "/run/user/1000/ssh-agent.sock",
        XAUTHORITY: "/home/user/.Xauthority",
        GIT_AUTHOR_NAME: "Jane Developer",
        GIT_AUTHOR_EMAIL: "jane.developer@example.com",
        GIT_COMMITTER_NAME: "Jane Committer",
        GIT_ASKPASS: "/usr/libexec/git-core/git-gui--askpass",
        SSH_ASKPASS: "/usr/bin/ksshaskpass-helper",
      },
    });

    const out = vault.obfuscateText(
      `tok=${ghVal} short=1234567 exact=${exactEight} a=${longTok} b=${shortTok} cred=${credVal} norm=plain-non-sensitive-value sock=/run/user/1000/ssh-agent.sock xauth=/home/user/.Xauthority`,
    );
    assert.ok(!out.includes(ghVal) && !out.includes(exactEight) && !out.includes(shortTok) && !out.includes("_extended_9999") && !out.includes(credVal));
    assert.match(out, /tok=\$\$GITHUBTOKEN_[a-f0-9]{10}\$\$/);
    assert.ok(out.includes("short=1234567") && out.includes("norm=plain-non-sensitive-value"));
    assert.ok(out.includes("sock=/run/user/1000/ssh-agent.sock") && out.includes("xauth=/home/user/.Xauthority"));
    assert.equal(vault.restoreText(out).includes(`a=${longTok} b=${shortTok}`), true);

    const safeIdentity =
      "Author: Jane Developer <jane.developer@example.com> Committer: Jane Committer ask=/usr/libexec/git-core/git-gui--askpass ssh=/usr/bin/ksshaskpass-helper";
    assert.equal(vault.obfuscateText(safeIdentity), safeIdentity);
  });

  it("protects emitted placeholders from partial rewrites and extracts URL credentials from env and runtime text", () => {
    const openAiVal = ["sk", "-proj-", "abcdefghijklm", "nopqrstuvwxyz", "123456"].join("");
    const labelLit = ["OPENAI", "KEY"].join("");
    const envPass = ["envdb", "pass", "9876"].join("");
    const runtimePass = ["runtime", "Redis", "Pass42"].join("");
    const vault = createSecretVault({
      loadConfigFiles: false,
      env: {
        LABEL_SECRET: labelLit,
        DATABASE_URL: makeUrlWithCred("postgres", "admin", envPass, "db.internal:5432/prod"),
      },
      entries: [{ pattern: labelLit, label: "CUSTLBL", mode: "obfuscate" }],
      log: createFakeLogger(),
    });

    const obf = vault.obfuscateText(`api=${openAiVal} bare=OPENAIKEY`);
    assert.ok(!obf.includes(openAiVal));
    assert.match(obf, /^api=\$\$OPENAIKEY_[a-f0-9]{10}\$\$ bare=\$\$[A-Z0-9]+_[a-f0-9]{10}\$\$$/);
    assert.equal(vault.restoreText(obf), `api=${openAiVal} bare=OPENAIKEY`);

    const fromEnv = vault.obfuscateText(`Connecting with ${envPass} to DB`);
    assert.ok(!fromEnv.includes(envPass));
    assert.match(fromEnv, /\$\$DATABASEURL_[a-f0-9]{10}\$\$/);
    assert.equal(vault.restoreText(fromEnv), `Connecting with ${envPass} to DB`);

    const runtimeUrl = makeUrlWithCred("redis", "default", runtimePass, "cache.internal:6379/0");
    const fromRuntime = vault.obfuscateText(runtimeUrl);
    assert.equal(fromRuntime.includes(runtimePass), false);
    assert.match(fromRuntime, /^redis:\/\/default:\$\$URLPASS_[a-f0-9]{10}\$\$@cache\.internal:6379\/0$/);
    assert.equal(vault.restoreText(fromRuntime), runtimeUrl);
  });

  it("redacts built-in credential patterns into deterministic, idempotent, reversible placeholders", () => {
    const vault = createSecretVault({ loadConfigFiles: false, env: {}, log: createFakeLogger() });
    const alpha = "abcdefghijklmnopqrstuvwxyz";
    const digits = "1234567890";
    const pemStart = ["-----BEGIN ", "RSA ", "PRIVATE KEY-----"].join("");
    const pemEnd = ["-----END ", "RSA ", "PRIVATE KEY-----"].join("");

    const samples = [
      { label: "GHTOKEN", val: ["ghp", "_", digits, alpha, "ABCD"].join("") },
      { label: "GLTOKEN", val: ["glpat", "-", alpha.slice(0, 24)].join("") },
      { label: "ANTHROPICKEY", val: ["sk", "-ant-api03-", alpha, digits.slice(0, 6)].join("") },
      { label: "OPENAIKEY", val: ["sk", "-proj-", alpha, digits.slice(0, 6)].join("") },
      { label: "AWSKEY", val: ["AKIA", "IOSFODNN7", "EXAMPLE"].join("") },
      { label: "GOOGLEKEY", val: ["AIza", "SyA", digits, alpha.slice(0, 22)].join("") },
      { label: "SLACKTOKEN", val: ["xoxb", "-", digits, "-", digits, "-", alpha.slice(0, 12)].join("") },
      { label: "NPMTOKEN", val: ["npm", "_", digits, alpha].join("") },
      { label: "STRIPEKEY", val: ["sk", "_live_", digits, alpha.slice(0, 16)].join("") },
      { label: "JWT", val: [["eyJ", "hbGciOiJIUzI1NiJ9"].join(""), ["eyJ", "zdWIiOiIxMjM0NTY3ODkwIn0"].join(""), [alpha.slice(0, 16), digits.slice(0, 5)].join("")].join(".") },
      { label: "PEMKEY", val: `${pemStart}\n${["TEST", "KEY", "BODY", "DATA"].join("")}\n${pemEnd}` },
    ];

    for (const { label, val } of samples) {
      const first = vault.obfuscateText(`prefix ${val} suffix`);
      assert.equal(first, vault.obfuscateText(`prefix ${val} suffix`), label);
      assert.ok(!first.includes(val), label);
      assert.match(first, new RegExp(`\\$\\$${label}_[a-f0-9]{10}\\$\\$`));
      assert.equal(vault.obfuscateText(first), first, label);
      assert.equal(vault.restoreText(first), `prefix ${val} suffix`, label);
    }

    const bearerRaw = `Authorization: Bearer ${["bearer", "unit", "sample", "9876543210"].join("_")}`;
    const bearerObf = vault.obfuscateText(bearerRaw);
    assert.match(bearerObf, /^Authorization: Bearer \$\$BEARER_[a-f0-9]{10}\$\$$/);
    assert.equal(vault.restoreText(bearerObf), bearerRaw);
  });

  it("loads project and global secrets.jsonc supporting reversible obfuscate vs one-way replace modes", () => {
    const projectDir = trackTempDir("sec-proj-");
    const homeDir = trackTempDir("sec-home-");
    fs.mkdirSync(path.join(projectDir, ".pi"), { recursive: true });
    fs.mkdirSync(path.join(homeDir, ".pi", "agent"), { recursive: true });

    const globalRev = ["global", "reversible", "value"].join("-");
    const oneWayLit = ["oneway", "never", "restore"].join("-");
    const urlOneWay = ["url", "oneway", "pass"].join("-");
    const fakePh = ["$$", "FAKE_1234567890", "$$"].join("");

    fs.writeFileSync(
      path.join(homeDir, ".pi", "agent", "secrets.jsonc"),
      `{
        // Global config with comments
        "entries": [
          { "value": "${globalRev}", "label": "GLOBSEC", "mode": "obfuscate" },
          { "value": "tiny", "label": "SHORT", "mode": "obfuscate" },
          { "value": "${oneWayLit}", "mode": "replace", "replacement": "[SCRUBBED]" }
        ]
      }`,
    );
    fs.writeFileSync(
      path.join(projectDir, ".pi", "secrets.jsonc"),
      `{
        /* Project custom regex + one-way replace */
        "entries": [
          { "pattern": "ACME_[A-Z0-9]{12}", "label": "ACME", "mode": "obfuscate" },
          { "pattern": "SSN-\\\\d{3}-\\\\d{2}-\\\\d{4}", "mode": "replace", "replacement": "${fakePh}" },
          { "value": "${urlOneWay}", "mode": "replace", "replacement": "[REDACTED]" }
        ]
      }`,
    );

    const vault = createSecretVault({ cwd: projectDir, homeDir, env: {}, log: createFakeLogger() });

    const gObf = vault.obfuscateText(`val=${globalRev}`);
    assert.match(gObf, /^val=\$\$GLOBSEC_[a-f0-9]{10}\$\$$/);
    assert.equal(vault.restoreText(gObf), `val=${globalRev}`);
    assert.equal(vault.obfuscateText("tiny"), "tiny");

    const pObf = vault.obfuscateText("key=ACME_ABCDEF123456");
    assert.match(pObf, /^key=\$\$ACME_[a-f0-9]{10}\$\$$/);
    assert.equal(vault.restoreText(pObf), "key=ACME_ABCDEF123456");

    const rLit = vault.obfuscateText(`item=${oneWayLit}`);
    assert.equal(rLit, "item=[SCRUBBED]");
    assert.equal(vault.restoreText(rLit), "item=[SCRUBBED]");

    const rReg = vault.obfuscateText("id=SSN-123-45-6789");
    assert.equal(rReg, `id=${fakePh}`);
    assert.equal(vault.restoreText(rReg), `id=${fakePh}`);

    const rUrl = vault.obfuscateText(makeUrlWithCred("postgres", "alice", urlOneWay, "db.local/app"));
    assert.equal(rUrl, "postgres://alice:[REDACTED]@db.local/app");
    assert.equal(vault.restoreText(rUrl), rUrl);
  });
});

describe("registerSecretObfuscation extension hooks (#1413)", () => {
  it("stays a no-op when disabled", async () => {
    const cwd = trackTempDir("sec-off-");
    const disabledVal = ["ghp", "_", "disabled", "0000000000111111111122222222"].join("");
    const { emit, getVault } = createHarness({ env: { GITHUB_TOKEN: disabledVal }, homeDir: cwd, logger: createFakeLogger() });

    await emit("session_start", {}, { cwd });
    assert.equal(getVault(), null);
    assert.equal(await emit("tool_result", { toolName: "bash", content: [{ type: "text", text: `val=${disabledVal}` }] }, { cwd }), undefined);
  });

  it("round-trips tool_result obfuscation through tool_call restoration without mutating system prompts", async () => {
    const cwd = trackTempDir("sec-on-");
    const homeDir = trackTempDir("sec-on-home-");
    const oneWayVal = ["oneway", "item", "9999"].join("-");
    fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".pi", "pi-config-settings.json"), JSON.stringify({ secret_obfuscation: true }));
    fs.writeFileSync(
      path.join(cwd, ".pi", "secrets.jsonc"),
      JSON.stringify({ entries: [{ value: oneWayVal, mode: "replace", replacement: "[ONEWAY]" }] }),
    );

    const apiVal = ["myapi", "unit", "value", "12345678"].join("_");
    const { emit } = createHarness({ env: { MY_API_TOKEN: apiVal }, homeDir, logger: createFakeLogger() });
    await emit("session_start", {}, { cwd });

    const toolRes = await emit(
      "tool_result",
      {
        toolName: "bash",
        content: [{ type: "text", text: `val=${apiVal} other=${oneWayVal}` }],
        structuredContent: { nested: { auth: `Bearer ${apiVal}` } },
      },
      { cwd },
    );
    const obfText = toolRes.content[0].text as string;
    assert.ok(!obfText.includes(apiVal) && obfText.includes("[ONEWAY]"));
    const placeholder = obfText.match(/\$\$MYAPITOKEN_[a-f0-9]{10}\$\$/)![0];
    assert.equal(toolRes.structuredContent.nested.auth, `Bearer ${placeholder}`);

    const callEvent = {
      type: "tool_call",
      toolName: "bash",
      input: { command: `curl -H "Authorization: Bearer ${placeholder}" https://example.com`, nested: { list: [placeholder, "[ONEWAY]"] } },
    };
    await emit("tool_call", callEvent, { cwd });
    assert.equal(callEvent.input.command, `curl -H "Authorization: Bearer ${apiVal}" https://example.com`);
    assert.deepEqual(callEvent.input.nested.list, [apiVal, "[ONEWAY]"]);

    const systemMsg = { role: "system", content: `Static system prompt mentioning ${apiVal} must stay cache-identical` };
    const ctxRes = await emit("context", { type: "context", messages: [systemMsg, { role: "user", content: `Use value ${apiVal} please` }] }, { cwd });
    assert.strictEqual(ctxRes.messages[0], systemMsg);
    assert.ok((ctxRes.messages[0].content as string).includes(apiVal));
    assert.equal(ctxRes.messages[1].content, `Use value ${placeholder} please`);
  });

  it("retains dynamic placeholders across reload/cwd changes and blocks unresolved placeholders after shutdown", async () => {
    const cwd1 = trackTempDir("sec-reload-1-");
    const cwd2 = trackTempDir("sec-reload-2-");
    const homeDir = trackTempDir("sec-reload-home-");
    for (const dir of [cwd1, cwd2]) {
      fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".pi", "pi-config-settings.json"), JSON.stringify({ secret_obfuscation: true }));
    }

    const { emit } = createHarness({ env: {}, homeDir, logger: createFakeLogger() });
    const ctx1 = { cwd: cwd1, sessionManager: { getSessionId: () => "sess-reload" } };
    const ctx2 = { cwd: cwd2, sessionManager: { getSessionId: () => "sess-reload" } };
    await emit("session_start", {}, ctx1);

    const dynamicTok = ["ghp", "_", "1234567890", "abcdefghijklmnopqrstuvwxyz", "WXYZ"].join("");
    const toolRes = await emit("tool_result", { toolName: "bash", content: [{ type: "text", text: `found=${dynamicTok}` }] }, ctx1);
    const placeholder = (toolRes.content[0].text as string).match(/\$\$GHTOKEN_[a-f0-9]{10}\$\$/)?.[0];
    assert.ok(placeholder);

    await emit("session_shutdown", { reason: "reload" }, ctx1);
    await emit("session_start", { reason: "reload" }, ctx2);
    const callAfterReload = { type: "tool_call", toolName: "bash", input: { command: `echo ${placeholder}` } };
    assert.equal(await emit("tool_call", callAfterReload, ctx2), undefined);
    assert.equal(callAfterReload.input.command, `echo ${dynamicTok}`);

    await emit("session_shutdown", { reason: "exit" }, ctx2);
    await emit("session_start", { reason: "startup" }, ctx2);
    const blocked = await emit(
      "tool_call",
      { type: "tool_call", toolName: "bash", input: { command: `curl -H "Authorization: Bearer ${placeholder}" https://example.com` } },
      ctx2,
    );
    assert.ok(blocked?.block);
    assert.match(blocked.reason, /Unresolved secret placeholder/);
  });
});

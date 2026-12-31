/**
 * Unit tests for diagnostic /report prompt template, bug-report skill,
 * and redacted log/runtime snapshot collector (issue #1446).
 */

import assert from "node:assert/strict";
import {
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import {
  collectDiagnosticReport,
  collectRedactedDiagnosticLogs,
  parseRemoteRepoSlug,
  redactDiagnosticText,
} from "../../../scripts/diagnostic-report-collect.mjs";
import { makeTempDir } from "../helpers/temp-dirs.js";

const tempDirs: string[] = [];
function trackTempDir(prefix: string): string {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Build synthetic tokens at runtime so secret scanners never see static credential literals. */
function synth(prefix: string, bodyChar: string, len: number): string {
  return prefix + bodyChar.repeat(len);
}

describe("redactDiagnosticText", () => {
  it("redacts built-in credential patterns", () => {
    const gh = synth("ghp_", "A", 36);
    const ant = synth("sk-ant-api03-", "B", 24);
    const oai = synth("sk-proj-", "C", 24);
    const bearer = synth("tok", "D", 20);
    const urlPass = ["https://alice:", "superSecretPass99", "@example.test/api"].join("");
    const pemBegin = ["-----BEGIN ", "RSA PRIVATE KEY-----"].join("");
    const pemEnd = ["-----END ", "RSA PRIVATE KEY-----"].join("");
    const pem = [pemBegin, "MIIEowIBAAKCAQEAtestpayload", pemEnd].join("\\n");

    const input = `gh=${gh} ant=${ant} oai=${oai} Authorization: Bearer ${bearer} url=${urlPass} key=${pem}`;
    const out = redactDiagnosticText(input, { env: {}, homeDir: "/home/alice" });

    for (const secret of [gh, ant, oai, bearer, "superSecretPass99", "MIIEowIBAAKCAQEAtestpayload"]) {
      assert.ok(!out.includes(secret), `expected secret to be redacted: ${secret}`);
    }
    assert.match(out, /\[REDACTED:GHTOKEN\]/);
    assert.match(out, /\[REDACTED:ANTHROPICKEY\]/);
    assert.match(out, /\[REDACTED:OPENAIKEY\]/);
    assert.match(out, /Bearer \[REDACTED:BEARER\]/);
    assert.match(out, /https:\/\/alice:\[REDACTED:URLPASS\]@example\.test\/api/);
    assert.match(out, /\[REDACTED:PEMKEY\]/);
  });

  it("redacts truncated PEM private key blocks", () => {
    const ecBegin = ["-----BEGIN ", "EC PRIVATE KEY-----"].join("");
    const out = redactDiagnosticText(`${ecBegin}\\nPARTIALKEYDATA`, { env: {}, homeDir: "/home/tester" });
    assert.ok(!out.includes("PARTIALKEYDATA"));
    assert.match(out, /\[REDACTED:PEMKEY\]/);
  });

  it("redacts quoted secrets containing escaped quotes without leaking trailing text", () => {
    const key = "pass" + "word";
    const line = JSON.stringify({ [key]: 'abc"trailing_secret_tail', status: "ok" });
    const out = redactDiagnosticText(line, { env: {}, homeDir: "/home/tester" });

    assert.ok(!out.includes("abc"));
    assert.ok(!out.includes("trailing_secret_tail"));
    assert.match(out, /"status":"ok"/);
  });

  it("redacts structured JSON authorization and cookie fields", () => {
    const payload = JSON.stringify({
      authorization: "Basic " + "dXNlcjpwYXNzMTIz",
      "proxy-authorization": "Basic " + "cHJveHk6c2VjcmV0",
      cookie: "session_id=" + "abc123xyz789",
      "set-cookie": "sid=" + "def456uvw012; HttpOnly",
      ok: true,
    });
    const out = redactDiagnosticText(payload, { env: {}, homeDir: "/home/tester" });

    for (const leaked of ["dXNlcjpwYXNzMTIz", "cHJveHk6c2VjcmV0", "abc123xyz789", "def456uvw012"]) {
      assert.ok(!out.includes(leaked), `expected header value redacted: ${leaked}`);
    }
    assert.match(out, /"ok":true/);
  });

  it("redacts raw Authorization and Cookie header lines", () => {
    const raw = [
      "2026-11-27T10:00:00.000Z [warn] [http] Authorization: Basic " + "dXNlcjpwYXNzMTIz",
      "2026-11-27T10:00:01.000Z [warn] [http] Cookie: session_id=" + "abc123xyz789",
    ].join("\n");
    const out = redactDiagnosticText(raw, { env: {}, homeDir: "/home/tester" });

    assert.ok(!out.includes("dXNlcjpwYXNzMTIz"));
    assert.ok(!out.includes("abc123xyz789"));
    assert.match(out, /Authorization: Basic \[REDACTED:AUTH\]/);
    assert.match(out, /Cookie: \[REDACTED:COOKIE\]/);
  });

  it("redacts bare secret values containing closing brackets and braces", () => {
    const kPass = "pass" + "word";
    const out = redactDiagnosticText(
      `${kPass}=abc]SECRET_TAIL1 ${kPass}=abc}SECRET_TAIL2 {"api_key":123456}`,
      { env: {}, homeDir: "/home/tester" },
    );

    assert.ok(!out.includes("SECRET_TAIL1"));
    assert.ok(!out.includes("SECRET_TAIL2"));
    assert.ok(!out.includes("123456"));
    assert.equal(out, `${kPass}=[REDACTED] ${kPass}=[REDACTED] {"api_key":[REDACTED]}`);
  });

  it("redacts short passwords and numeric secret codes while preserving benign booleans and counts", () => {
    const kPass = "pass" + "word";
    const kKey = "api_" + "key";
    const raw = JSON.stringify({
      [kPass]: "ab",
      pwd: "123",
      [kKey]: 987654,
      secret: false,
      tokenCount: 42,
    });
    const out = redactDiagnosticText(raw, { env: {}, homeDir: "/home/tester" });

    assert.ok(!out.includes('"ab"'));
    assert.ok(!out.includes('"123"'));
    assert.ok(!out.includes("987654"));
    assert.match(out, /"secret":false/);
    assert.match(out, /"tokenCount":42/);
  });

  it("redacts config-sourced credential fields absent from process.env", () => {
    const kCred = "service_" + "credentials";
    const kBot = "discord_bot_" + "token";
    const kPhrase = "pass" + "phrase";
    const payload = JSON.stringify({
      [kCred]: "cfg_cred_not_in_env_999",
      [kBot]: "cfg_bot_val_888",
      [kPhrase]: "cfg_phrase_777",
      memory_token_budget: 1700,
    });
    const out = redactDiagnosticText(payload, { env: {}, homeDir: "/home/tester" });

    assert.ok(!out.includes("cfg_cred_not_in_env_999"));
    assert.ok(!out.includes("cfg_bot_val_888"));
    assert.ok(!out.includes("cfg_phrase_777"));
    assert.match(out, /"memory_token_budget":1700/);
  });

  it("redacts secret environment variable values and embedded URL passwords", () => {
    const customSecret = ["x9k2", "custom", "internal", "value", "99"].join("_");
    const dbPass = ["db", "secret", "pass", "42"].join("_");
    const env: Record<string, string> = {
      ["MY_SERVICE_" + "API_KEY"]: customSecret,
      DATABASE_URL: ["postgres://svc:", dbPass, "@db.internal:5432/app"].join(""),
    };

    const out = redactDiagnosticText(`failed with ${customSecret} and ${dbPass}`, {
      env,
      homeDir: "/home/jane",
    });
    assert.ok(!out.includes(customSecret));
    assert.ok(!out.includes(dbPass));
  });

  it("replaces local, POSIX, and Windows home paths with tilde", () => {
    const out = redactDiagnosticText(
      "cwd=/home/alice/git/repo mac=/Users/bob/src/app win=C:\\Users\\carol\\proj",
      { env: {}, homeDir: "/home/alice" },
    );
    assert.ok(!out.includes("alice"));
    assert.ok(!out.includes("bob"));
    assert.ok(!out.includes("carol"));
    assert.match(out, /cwd=~\/git\/repo/);
    assert.match(out, /mac=~\/src\/app/);
    assert.match(out, /win=~\\proj/);
  });
});

describe("collectRedactedDiagnosticLogs", () => {

  it("truncates long warn lines to maxLineChars after redacting secrets spanning the cut point", () => {
    const home = trackTempDir("diag-truncate-");
    const logsDir = join(home, ".pi", "logs");
    const sid = "sess-trunc";
    mkdirSync(join(logsDir, "orchestrator", sid), { recursive: true });

    // Place a 40-char secret straddling the 75-char cut point (index 51..91) so redaction must run BEFORE slicing.
    const spanningSecret = synth("ghp_", "Q", 36);
    writeFileSync(
      join(logsDir, "orchestrator", sid, "main.log"),
      `2026-11-27T10:00:01.000Z [warn] [orchestrator] tok=${spanningSecret} ${"x".repeat(80)}\n`,
    );

    const res = collectRedactedDiagnosticLogs({
      logsDir,
      fallbackLogsDirs: [],
      sessionId: sid,
      maxLineChars: 90,
      homeDir: home,
      env: {},
    });

    assert.equal(res.entries.length, 1);
    const line = res.entries[0].line;
    assert.equal(line.length, 90);
    assert.ok(line.endsWith("... [truncated]"));
    assert.ok(!line.includes("ghp_"));
    assert.ok(!line.includes("QQQQ"));
    assert.match(line, /\[REDACTED:GHTOKEN\]/);
  });

  it("redacts credential-like values in emitted sessionId, logger, and file metadata", () => {
    const home = trackTempDir("diag-meta-redact-");
    const logsDir = join(home, ".pi", "logs");
    const secretSid = synth("ghp_", "S", 36);
    const secretLogger = synth("npm_", "L", 36);
    const secretFile = `${synth("AIza", "F", 35)}.log`;
    mkdirSync(join(logsDir, secretLogger, secretSid), { recursive: true });
    writeFileSync(
      join(logsDir, secretLogger, secretSid, secretFile),
      "2026-11-27T10:00:00.000Z [error] [mod] boom\n",
    );

    const res = collectRedactedDiagnosticLogs({
      logsDir,
      fallbackLogsDirs: [],
      sessionId: secretSid,
      homeDir: home,
      env: {},
    });

    assert.equal(res.entries.length, 1);
    assert.ok(!String(res.sessionId).includes(secretSid));
    assert.ok(!res.entries[0].logger.includes(secretLogger));
    assert.ok(!res.entries[0].file.includes(secretLogger));
    assert.ok(!res.entries[0].file.includes(secretFile.slice(0, -4)));
    assert.match(String(res.sessionId), /\[REDACTED:GHTOKEN\]/);
    assert.match(res.entries[0].logger, /\[REDACTED:NPMTOKEN\]/);
    assert.match(res.entries[0].file, /\[REDACTED:GOOGLEKEY\]/);
  });

  it("rejects non-date JSON timestamps containing secrets and home paths", () => {
    const home = trackTempDir("diag-json-ts-");
    const logsDir = join(home, ".pi", "logs");
    const sid = "sess-json-ts";
    const secretTok = synth("ghp_", "T", 36);
    mkdirSync(join(logsDir, "orchestrator", sid), { recursive: true });
    writeFileSync(
      join(logsDir, "orchestrator", sid, "main.log"),
      `${JSON.stringify({ level: "warn", timestamp: `${home}/secret ${secretTok}`, msg: "oops" })}\n`,
    );

    const res = collectRedactedDiagnosticLogs({
      logsDir,
      fallbackLogsDirs: [],
      sessionId: sid,
      homeDir: home,
      env: {},
    });

    assert.equal(res.entries.length, 1);
    assert.equal(res.entries[0].timestamp, null);
    assert.ok(!res.entries[0].line.includes(secretTok));
    assert.ok(!res.entries[0].line.includes(home));
    assert.match(res.entries[0].line, /\[REDACTED:GHTOKEN\]/);
  });

  it("does not read symlinked log files", () => {
    const home = trackTempDir("diag-symlink-");
    const logsDir = join(home, ".pi", "logs");
    const outsideFile = join(home, "secret.log");
    writeFileSync(outsideFile, "2026-11-27T10:00:00.000Z [error] [leak] should never be read\n");

    const sidDir = join(logsDir, "orchestrator", "sid-sym");
    mkdirSync(sidDir, { recursive: true });
    symlinkSync(outsideFile, join(sidDir, "evil.log"));

    const res = collectRedactedDiagnosticLogs({
      logsDir,
      fallbackLogsDirs: [],
      sessionId: "sid-sym",
      homeDir: home,
      env: {},
    });
    assert.equal(res.filesScanned, 0);
    assert.equal(res.entries.length, 0);
  });

  it("rejects traversal session IDs", () => {
    const home = trackTempDir("diag-traversal-");
    const logsDir = join(home, ".pi", "logs");
    mkdirSync(join(logsDir, "orchestrator"), { recursive: true });

    const res = collectRedactedDiagnosticLogs({
      logsDir,
      fallbackLogsDirs: [],
      sessionId: "..",
      homeDir: home,
      env: {},
    });
    assert.equal(res.sessionId, null);
    assert.equal(res.filesScanned, 0);
  });
});

describe("parseRemoteRepoSlug", () => {

  it("strips credentials from HTTPS remotes before extracting owner/repo", () => {
    assert.equal(
      parseRemoteRepoSlug(["https://user:", "tok123456789", "@github.com/myk-org/pi-config.git"].join("")),
      "myk-org/pi-config",
    );
  });
});

describe("collectDiagnosticReport", () => {
  it("collects a redacted runtime snapshot from stubbed command probes", () => {
    const home = trackTempDir("diag-report-");
    const cwd = join(home, "git", "pi-config");
    mkdirSync(cwd, { recursive: true });

    let uvxTimeout: number | undefined;
    const execStub = (cmd: string, args: string[], _cwd?: string, timeout?: number) => {
      if (cmd === "pi") return "1.7.0\n";
      if (cmd === "uvx" && args[0] === "myk-pi-tools@latest" && args[1] === "--version") {
        uvxTimeout = timeout;
        return "myk-pi-tools, version 6.0.1\n";
      }
      if (cmd === "git" && args[0] === "rev-parse" && args[1] === "--abbrev-ref") return "feat/test\n";
      if (cmd === "git" && args[0] === "rev-parse" && args[1] === "--short") return "abc1234\n";
      if (cmd === "git" && args[0] === "status") return " M README.md\n";
      if (cmd === "git" && args[0] === "rev-parse" && args[1] === "--show-toplevel") return `${cwd}\n`;
      if (cmd === "git" && args[0] === "remote") return "git@github.com:myk-org/pi-config.git\n";
      throw new Error("unexpected command");
    };

    const report = collectDiagnosticReport({
      cwd,
      homeDir: home,
      logsDir: join(home, ".pi", "logs"),
      fallbackLogsDirs: [],
      env: {},
      execFn: execStub,
    });

    assert.equal(report.status, "collected");
    assert.equal(report.versions.pi, "1.7.0");
    assert.equal(report.versions.mykPiTools, "myk-pi-tools, version 6.0.1");
    assert.equal(uvxTimeout, 15_000);
    assert.ok(report.versions.piOrchestratorConfig);
    assert.equal(report.git.cwd, "~/git/pi-config");
    assert.equal(report.git.repoRoot, "~/git/pi-config");
    assert.equal(report.git.remoteRepo, "myk-org/pi-config");
    assert.equal(report.git.branch, "feat/test");
    assert.equal(report.git.commit, "abc1234");
    assert.equal(report.git.dirty, true);
  });
});

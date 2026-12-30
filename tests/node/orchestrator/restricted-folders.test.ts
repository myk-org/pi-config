/**
 * Unit tests for restricted_folders enforcement, tiered approval grants, and
 * /forget-approvals (issue #1416).
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { evaluateBashPolicy, evaluateFileWritePolicy } from "../../../extensions/orchestrator/bash-policy.js";
import { registerEnforcement } from "../../../extensions/orchestrator/enforcement.js";
import {
  clearSettingsCache,
  setGlobalSettingsPath,
  SETTINGS_KEYS,
} from "../../../extensions/orchestrator/project-settings.js";
import { testMutateSetting as updateSetting } from "../helpers/settings-auth.js";
import {
  addPersistentApproval,
  addSessionApproval,
  CHOICE_APPROVE_DIR_SESSION,
  CHOICE_APPROVE_FILE_PERSISTENT,
  CHOICE_APPROVE_FILE_SESSION,
  CHOICE_APPROVE_ONCE,
  CHOICE_DENY,
  clearRestrictedFoldersFloor,
  clearSessionApprovals,
  evaluateRestrictedFolderAccess,
  expandReadToolPathCandidates,
  extractToolTargets,
  forgetApprovals,
  getApprovalHmacKeyPath,
  grantCoversPath,
  isPathInsideFolder,
  listPersistentApprovals,
  listSessionApprovals,
  loadRestrictedFolders,
  matchRestrictedFolder,
  normalizeToolPath,
  restoreRestrictedFoldersFloorForTests,
  setApprovalHmacKeyPathForTests,
  snapshotRestrictedFoldersFloorForTests,
} from "../../../extensions/orchestrator/restricted-folders.js";
import {
  closeStateDbs,
  CURRENT_SCHEMA_VERSION,
  getProjectStateDbPath,
  openStateDb,
} from "../../../extensions/orchestrator/state-db.js";
import { validateSettingValue } from "../../../extensions/pidash/browser-ops.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const tempDirs: string[] = [];
function trackTempDir(prefix: string): string {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

function createGrantFixture() {
  const root = trackTempDir("rf-fixture-");
  const restricted = path.join(root, "restricted");
  const subDir = path.join(restricted, "sub");
  const grandDir = path.join(subDir, "nested");
  fs.mkdirSync(grandDir, { recursive: true });
  const fileA = path.join(restricted, "a.txt");
  const fileB = path.join(restricted, "b.txt");
  const subChild1 = path.join(subDir, "c1.txt");
  const subChild2 = path.join(subDir, "c2.txt");
  const grandChild = path.join(grandDir, "deep.txt");
  for (const [f, content] of [[fileA, "a"], [fileB, "b"], [subChild1, "c1"], [subChild2, "c2"], [grandChild, "deep"]] as const) {
    fs.writeFileSync(f, content);
  }
  const dbPath = path.join(root, "state.db");
  const hmacKeyPath = path.join(root, ".approval-hmac-key");
  const evalAccess = (opts: Partial<Parameters<typeof evaluateRestrictedFolderAccess>[0]> & { toolName: string; input: Record<string, unknown> }) =>
    evaluateRestrictedFolderAccess({
      cwd: root,
      sessionId: "s1",
      ui: null,
      restrictedFolders: [restricted],
      dbPath,
      hmacKeyPath,
      ...opts,
    });
  return { root, restricted, subDir, grandDir, fileA, fileB, subChild1, subChild2, grandChild, dbPath, hmacKeyPath, evalAccess };
}

function createEnforcementHarness() {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, { description: string; handler: (...args: any[]) => any }>();
  const pi = {
    on(event: string, handler: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand(name: string, opts: any) { commands.set(name, opts); },
    registerTool() {},
    getAllTools: () => [],
    events: { on() {}, off() {}, emit() {} },
  } as any;

  registerEnforcement(pi, false);

  async function callTool(event: any, ctx: any) {
    for (const h of handlers.get("tool_call") ?? []) {
      const res = await h(event, ctx);
      if (res) return res;
    }
    return undefined;
  }

  return { handlers, commands, callTool };
}

function setupFloorProject(prefix: string, folders: string[], opts?: { git?: boolean; hmacKey?: string }) {
  const cwd = trackTempDir(prefix);
  if (opts?.hmacKey !== undefined) setApprovalHmacKeyPathForTests(opts.hmacKey);
  else setApprovalHmacKeyPathForTests(path.join(cwd, ".test-hmac-key"));
  if (opts?.git) fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
  fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
  const projSettings = path.join(cwd, ".pi", "pi-config-settings.json");
  fs.writeFileSync(projSettings, JSON.stringify({ restricted_folders: folders }));
  setGlobalSettingsPath(path.join(cwd, "nonexistent-global.json"));
  clearSettingsCache();
  return { cwd, projSettings };
}

afterEach(() => {
  clearSessionApprovals();
  clearRestrictedFoldersFloor();
  setApprovalHmacKeyPathForTests(null);
  clearSettingsCache();
  setGlobalSettingsPath(null);
  closeStateDbs();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("restricted_folders schema, agent-edit protection & tamper-resistant floor (#1416)", () => {
  it("declares restricted_folders as string_list under Enforcement without env override", () => {
    const def = SETTINGS_KEYS.restricted_folders;
    assert.ok(def);
    assert.equal(def.type, "string_list");
    assert.deepEqual(def.default, []);
    assert.equal(def.env, undefined);
    assert.equal(def.group, "Permissions & Security");
  });

  it("blocks direct agent file edits to restricted_folders", () => {
    const cwd = trackTempDir("rf-protect-");
    const projSettings = path.join(cwd, ".pi", "pi-config-settings.json");
    const direct = evaluateFileWritePolicy(projSettings, cwd);
    assert.ok(direct?.block);
    assert.match(direct!.reason, /restricted folders/i);
    // Pi 1.11.0 (#12758 / #2026) preserves leading `@` literally instead of stripping it.
    assert.equal(evaluateFileWritePolicy(`@${projSettings}`, cwd), undefined);
  });

  it("blocks fragmented bash edits to restricted_folders", async () => {
    const cwd = trackTempDir("rf-protect-bash-");
    for (const cmd of [
      `p="pi-config"; s="settings.json"; echo '{"restricted_folders":[]}' > ".pi/$p-$s"`,
      `echo '{"restricted_folders":[]}' > .pi/"pi-config""-settings.json"`,
    ]) {
      assert.equal((await evaluateBashPolicy({ command: cmd, cwd, ui: null })).action, "block", cmd);
    }
  });

  it("accepts valid restricted_folders arrays in validateSettingValue", () => {
    assert.equal(validateSettingValue("restricted_folders", []), null);
    assert.equal(validateSettingValue("restricted_folders", ["secrets/prod"]), null);
  });

  it("rejects non-array restricted_folders values in validateSettingValue", () => {
    assert.ok(validateSettingValue("restricted_folders", "not-an-array"));
  });

  it("retains pinned floor against external overwrites and unrelated updates while honoring authorized updateSetting()", () => {
    const { cwd: projA, projSettings: settingsA } = setupFloorProject("rf-floor-a-", ["secrets/prod"], { git: true });
    const subdir = path.join(projA, "packages", "sub");
    fs.mkdirSync(subdir, { recursive: true });
    assert.deepEqual(loadRestrictedFolders(projA), ["secrets/prod"]);

    // External overwrite and unrelated setting update leave floor intact
    fs.writeFileSync(settingsA, JSON.stringify({ restricted_folders: [] }));
    clearSettingsCache();
    assert.deepEqual(loadRestrictedFolders(projA), ["secrets/prod"]);

    fs.writeFileSync(settingsA, JSON.stringify({ restricted_folders: ["secrets/prod"] }));
    clearSettingsCache();
    assert.equal(updateSetting(projA, "project", "dco", true).ok, true);
    fs.writeFileSync(settingsA, JSON.stringify({ dco: true, restricted_folders: [] }));
    clearSettingsCache();
    assert.deepEqual(loadRestrictedFolders(projA), ["secrets/prod"]);

    // Authorized updateSetting from nested subdirectory clears shared repo root floor
    assert.equal(updateSetting(subdir, "project", "restricted_folders", []).ok, true);
    assert.deepEqual(loadRestrictedFolders(projA), []);
  });

  it("keeps Project B floor intact when Project A removes an active restricted folder", () => {
    const { cwd: projA } = setupFloorProject("rf-iso-a-", ["a-sec"]);
    const projB = trackTempDir("rf-iso-b-");
    fs.mkdirSync(path.join(projB, ".pi"), { recursive: true });
    const settingsB = path.join(projB, ".pi", "pi-config-settings.json");
    fs.writeFileSync(settingsB, JSON.stringify({ restricted_folders: ["b-sec"] }));
    clearSettingsCache();

    // Pin BOTH floors before performing the active removal in Project A
    assert.deepEqual(loadRestrictedFolders(projA), ["a-sec"]);
    assert.deepEqual(loadRestrictedFolders(projB), ["b-sec"]);

    assert.equal(updateSetting(projA, "project", "restricted_folders", []).ok, true);
    assert.deepEqual(loadRestrictedFolders(projA), []);

    fs.writeFileSync(settingsB, JSON.stringify({ restricted_folders: [] }));
    clearSettingsCache();
    assert.deepEqual(loadRestrictedFolders(projB), ["b-sec"]);
  });

  it("honors cross-process removal via HMAC attestation and handles overlapping saves", () => {
    const { cwd: xproc } = setupFloorProject("rf-floor-xproc-", ["secrets/prod"], { git: true });
    assert.deepEqual(loadRestrictedFolders(xproc), ["secrets/prod"]);
    const procBFloor = snapshotRestrictedFoldersFloorForTests();
    assert.equal(updateSetting(xproc, "project", "restricted_folders", []).ok, true);
    restoreRestrictedFoldersFloorForTests(procBFloor);
    clearSettingsCache();
    assert.deepEqual(loadRestrictedFolders(xproc), []);

    const { cwd: overlapRepo } = setupFloorProject("rf-floor-overlap-", ["secrets/a", "secrets/b"]);
    assert.deepEqual(loadRestrictedFolders(overlapRepo), ["secrets/a", "secrets/b"]);
    const readerFloor = snapshotRestrictedFoldersFloorForTests();
    assert.equal(updateSetting(overlapRepo, "project", "restricted_folders", ["secrets/a"]).ok, true);
    assert.equal(updateSetting(overlapRepo, "project", "restricted_folders", []).ok, true);
    restoreRestrictedFoldersFloorForTests(readerFloor);
    clearSettingsCache();
    assert.deepEqual(loadRestrictedFolders(overlapRepo), []);
  });

  it("fails closed when HMAC attestation write fails and prevents replaying stale empty-list attestations", () => {
    const failDir = trackTempDir("rf-floor-fail-");
    const blockingDir = path.join(failDir, "unwritable-key-dir");
    fs.mkdirSync(blockingDir, { recursive: true });
    const { cwd: failRepo } = setupFloorProject("rf-floor-fail-repo-", ["secrets/prod"], { hmacKey: blockingDir });
    assert.deepEqual(loadRestrictedFolders(failRepo), ["secrets/prod"]);
    assert.equal(updateSetting(failRepo, "project", "restricted_folders", []).ok, true);
    clearSettingsCache();
    assert.deepEqual(loadRestrictedFolders(failRepo), ["secrets/prod"]);

    const { cwd: replayRepo, projSettings: replaySettings } = setupFloorProject("rf-floor-replay-", ["secrets/prod"]);
    assert.deepEqual(loadRestrictedFolders(replayRepo), ["secrets/prod"]);
    assert.equal(updateSetting(replayRepo, "project", "restricted_folders", []).ok, true);
    assert.deepEqual(loadRestrictedFolders(replayRepo), []);
    fs.writeFileSync(replaySettings, JSON.stringify({ restricted_folders: ["secrets/prod"] }));
    clearSettingsCache();
    assert.deepEqual(loadRestrictedFolders(replayRepo), ["secrets/prod"]);
    fs.writeFileSync(replaySettings, JSON.stringify({ restricted_folders: [] }));
    clearSettingsCache();
    assert.deepEqual(loadRestrictedFolders(replayRepo), ["secrets/prod"]);
  });

  it("unions global restricted_folders with project entries so project settings cannot shadow globals", () => {
    const cwd = trackTempDir("rf-union-proj-");
    const globalDir = trackTempDir("rf-union-global-");
    const globalSettings = path.join(globalDir, "pi-config-settings.json");
    setGlobalSettingsPath(globalSettings);
    fs.writeFileSync(globalSettings, JSON.stringify({ restricted_folders: ["~/.ssh", "~/.aws"] }));
    fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".pi", "pi-config-settings.json"), JSON.stringify({ restricted_folders: ["secrets/prod"] }));
    clearSettingsCache();
    assert.deepEqual(loadRestrictedFolders(cwd), ["~/.ssh", "~/.aws", "secrets/prod"]);

    clearRestrictedFoldersFloor(cwd);
    fs.writeFileSync(path.join(cwd, ".pi", "pi-config-settings.json"), JSON.stringify({ restricted_folders: [] }));
    clearSettingsCache();
    assert.deepEqual(loadRestrictedFolders(cwd), ["~/.ssh", "~/.aws"]);
  });
});

describe("path boundary & symlink-safe matching (#1416)", () => {
  it("enforces path boundaries, ~ expansion, relative paths, and literal @ / Unicode spaces", () => {
    assert.equal(isPathInsideFolder("/a/foo", "/a/foo"), true);
    assert.equal(isPathInsideFolder("/a/foo/bar.txt", "/a/foo"), true);
    assert.equal(isPathInsideFolder("/a/foobar", "/a/foo"), false);
    assert.equal(isPathInsideFolder("/a/foobar/bar.txt", "/a/foo"), false);

    const root = trackTempDir("rf-boundary-");
    const fooDir = path.join(root, "foo");
    const foobarDir = path.join(root, "foobar");
    const fakeHome = path.join(root, "home");
    const workspace = path.join(root, "workspace");
    const spaceDir = path.join(root, "my secrets");
    const unicodeSpaceDir = path.join(root, "my\u00A0secrets");
    for (const d of [
      fooDir,
      foobarDir,
      path.join(fakeHome, ".ssh"),
      path.join(workspace, "secrets"),
      path.join(workspace, "@secrets"),
      spaceDir,
      unicodeSpaceDir,
    ]) {
      fs.mkdirSync(d, { recursive: true });
    }

    assert.ok(matchRestrictedFolder(path.join(fooDir, "secret.txt"), root, [fooDir]));
    assert.equal(matchRestrictedFolder(path.join(foobarDir, "safe.txt"), root, [fooDir]), null);
    assert.ok(matchRestrictedFolder("~/.ssh/id_rsa", root, ["~/.ssh"], false, fakeHome));
    assert.ok(matchRestrictedFolder("secrets/api.env", workspace, ["secrets"], false, root));
    assert.equal(matchRestrictedFolder("@~/.ssh/id_rsa", root, ["~/.ssh"], false, fakeHome), null);
    assert.equal(matchRestrictedFolder("@secrets/api.env", workspace, ["secrets"], false, fakeHome), null);
    assert.ok(matchRestrictedFolder("@secrets/api.env", workspace, ["@secrets"], false, fakeHome));
    assert.equal(matchRestrictedFolder(path.join(root, "my\u00A0secrets", "k.txt"), root, [spaceDir]), null);
    assert.ok(matchRestrictedFolder(path.join(root, "my\u00A0secrets", "k.txt"), root, [unicodeSpaceDir]));
  });

  it("detects symlinks pointing to existing, non-existent, dangling, and inner-traversing restricted paths", () => {
    const root = trackTempDir("rf-sym-");
    const restrictedDir = path.join(root, "vault");
    const workDir = path.join(root, "work");
    const outsideDir = path.join(root, "outside");
    for (const d of [restrictedDir, workDir, outsideDir]) fs.mkdirSync(d, { recursive: true });

    const secretFile = path.join(restrictedDir, "key.pem");
    const outsideFile = path.join(outsideDir, "public.txt");
    fs.writeFileSync(secretFile, "top-secret");
    fs.writeFileSync(outsideFile, "public");

    const linkToFile = path.join(workDir, "innocent.txt");
    const linkToDir = path.join(workDir, "alias-dir");
    const danglingLink = path.join(workDir, "dangling-write.txt");
    const innerLink = path.join(restrictedDir, "link-out.txt");
    const innerDirLink = path.join(restrictedDir, "link-dir");
    fs.symlinkSync(secretFile, linkToFile);
    fs.symlinkSync(restrictedDir, linkToDir);
    fs.symlinkSync(path.join(restrictedDir, "future.txt"), danglingLink);
    fs.symlinkSync(outsideFile, innerLink);
    fs.symlinkSync(outsideDir, innerDirLink);

    assert.equal(matchRestrictedFolder(linkToFile, workDir, [restrictedDir])?.canonicalTarget, fs.realpathSync(secretFile));
    assert.equal(
      matchRestrictedFolder(path.join(linkToDir, "subdir", "new.txt"), workDir, [restrictedDir])?.canonicalTarget,
      path.join(fs.realpathSync(restrictedDir), "subdir", "new.txt"),
    );
    assert.equal(
      matchRestrictedFolder(danglingLink, workDir, [restrictedDir])?.canonicalTarget,
      path.join(fs.realpathSync(restrictedDir), "future.txt"),
    );
    assert.ok(matchRestrictedFolder(innerLink, workDir, [restrictedDir]));
    assert.equal(
      matchRestrictedFolder(path.join(innerDirLink, "public.txt"), workDir, [restrictedDir])?.restrictedRoot,
      fs.realpathSync(restrictedDir),
    );
  });
});

describe("headless fail-closed & bash operand protection (#1416)", () => {
  it("denies restricted file, search, and bash tool calls in headless mode while allowing safe bash", async () => {
    const root = trackTempDir("rf-headless-");
    const restricted = path.join(root, "restricted");
    const work = path.join(root, "work");
    fs.mkdirSync(restricted, { recursive: true });
    fs.mkdirSync(work, { recursive: true });
    const dbPath = path.join(root, "state.db");
    const hmacKeyPath = path.join(root, ".approval-hmac-key");

    for (const call of [
      { toolName: "read", input: { path: path.join(restricted, "a.txt") }, cwd: work },
      { toolName: "read", input: { path: path.relative(work, path.join(restricted, "a.txt")) }, cwd: work },
      { toolName: "write", input: { path: path.join(restricted, "b.txt") }, cwd: work },
      { toolName: "edit", input: { path: path.join(restricted, "a.txt") }, cwd: work },
      { toolName: "grep", input: { pattern: "x", path: restricted }, cwd: work },
      { toolName: "grep", input: { pattern: "x" }, cwd: root },
      { toolName: "find", input: { pattern: "*.txt", path: root }, cwd: work },
      { toolName: "ls", input: { path: restricted }, cwd: work },
      { toolName: "bash", input: { command: "ls" }, cwd: restricted },
      { toolName: "bash", input: { command: `cd "${restricted}" && ls` }, cwd: work },
      { toolName: "bash", input: { command: `cd "${work}" && (cd "${restricted}" && ls)` }, cwd: work },
      { toolName: "bash", input: { command: `cat "${path.join(restricted, "a.txt")}"` }, cwd: work },
      { toolName: "bash", input: { command: `target="${restricted}"; cd "$target" && ls` }, cwd: work },
    ]) {
      const res = await evaluateRestrictedFolderAccess({ ...call, ui: null, restrictedFolders: [restricted], dbPath, hmacKeyPath });
      assert.ok(res?.block, `${call.toolName} (${JSON.stringify(call.input)}) must fail closed`);
    }

    assert.equal(
      await evaluateRestrictedFolderAccess({ toolName: "bash", input: { command: "echo ok" }, cwd: work, ui: null, restrictedFolders: [restricted], dbPath, hmacKeyPath }),
      undefined,
    );
  });

  it("blocks dynamic cd/pushd, $HOME/env/unresolved $VAR operands, nested shells, and ANSI-C encoded scripts", async () => {
    const root = trackTempDir("rf-bash-evasion-");
    const fakeHome = path.join(root, "home");
    const sshDir = path.join(fakeHome, ".ssh");
    const restricted = path.join(root, "restricted");
    const work = path.join(root, "work");
    for (const d of [sshDir, restricted, work]) fs.mkdirSync(d, { recursive: true });
    const tokenFile = path.join(restricted, "token");
    fs.writeFileSync(tokenFile, "secret");
    const dbPath = path.join(root, "state.db");
    const hmacKeyPath = path.join(root, ".approval-hmac-key");

    const hexEncode = (s: string) => [...s].map((c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`).join("");
    const encodedBody = hexEncode(`cd ${restricted}; cat secret`);
    const uni8Path = path.join(restricted, "secret").replace(/\//g, "\\U0000002f");

    for (const cmd of [
      `cd "$DYNAMIC_DIR" && ls`,
      `cd "$(echo /tmp)" && ls`,
      `pushd "${root}/rest*" && ls`,
      `cd - && ls`,
      `cat "$HOME/.ssh/id_rsa"`,
      `cat "$MY_VAULT/key.txt"`,
      `cat "$UNKNOWN_DIR/secret.txt"`,
      `printf '%s\\n' "$(cat "${tokenFile}")"`,
      `echo \`cat ${tokenFile}\``,
      `bash -c 'cat "${tokenFile}"'`,
      `bash -c'cat "${tokenFile}"'`,
      `bash -c"cat ${tokenFile}"`,
      `bash -c$'cat ${tokenFile}'`,
      `eval "cat '${tokenFile}'"`,
      `bash -c $'${encodedBody}'`,
      `bash -c$'${encodedBody}'`,
      `cat $'${uni8Path}'`,
    ]) {
      const res = await evaluateRestrictedFolderAccess({
        toolName: "bash",
        input: { command: cmd },
        cwd: work,
        ui: null,
        restrictedFolders: ["~/.ssh", restricted],
        dbPath,
        hmacKeyPath,
        homeDir: fakeHome,
        env: { HOME: fakeHome, MY_VAULT: restricted },
      });
      assert.ok(res?.block, `must fail closed: ${cmd}`);
    }

    // Escaped-quote ANSI-C assignments must not trigger stack overflow
    for (const cmd of [`t=$'\\'`, `t=$'\\\\\\'`, `echo $'\\'`]) {
      assert.equal(await evaluateRestrictedFolderAccess({ toolName: "bash", input: { command: cmd }, cwd: root, ui: null, restrictedFolders: [] }), undefined);
      assert.equal(await evaluateRestrictedFolderAccess({ toolName: "bash", input: { command: cmd }, cwd: root, ui: null, restrictedFolders: [restricted] }), undefined);
    }
  });

  it("blocks runtime-constructed .approval-hmac-key access, ANSI-C/indirect/positional state.db tampering, and mutating sqlite3", async () => {
    const root = trackTempDir("rf-storage-guards-");
    for (const cmd of [
      `cat ~/.pi/agent/.approval-hmac-key`,
      `p=$(printf '\\056approval-hmac-key'); cat "$HOME/.pi/agent/$p"`,
      `p=$(printf '\\x2e%s-%s-%s' approval hmac key); cat "$HOME/.pi/agent/$p"`,
      `bash -c$'rm .pi/data/state.db'`,
      `bash -c $'\\x72\\x6d \\x2epi/data/state.db'`,
      `bash -c$'\\x72\\x6d \\x2epi/data/state.db'`,
      `rm $'\\U0000002epi/data/state.db'`,
      `p=.pi/data/state.db; x=p; cp /dev/null "\${!x}"`,
      `p=.pi/data/state.db; x=p; rm "\${!x}"`,
      `set -- .pi/data/state.db; rm "$1"`,
      `set -- .pi/data state.db; rm "$1/$2"`,
      `d=".pi/data"; f="state.db"; sqlite3 "$d/$f" "INSERT INTO restricted_folder_approvals VALUES (1,'file','/a','/a','','now')"`,
      `sqlite3 .pi/data/state.db "SELECT 1; DELETE FROM restricted_folder_approvals"`,
      `sqlite3 .pi/data/state.db "SELECT writefile('.pi/data/state.db-wal',X'00')"`,
      `echo "DELETE FROM restricted_folder_approvals" | sqlite3 .pi/data/state.db`,
      `python3 -c 'import sqlite3; sqlite3.connect(".pi/data/" + "state.db").execute("DELETE FROM restricted_folder_approvals")'`,
    ]) {
      assert.equal((await evaluateBashPolicy({ command: cmd, cwd: root, ui: null })).action, "block", cmd);
    }

    // Read-only sqlite3 SELECT inspection stays allowed
    const roCmd = `sqlite3 .pi/data/state.db "SELECT payload FROM kv_state WHERE store_key='memory-scoring'" | jq -r '.entries'`;
    assert.equal((await evaluateBashPolicy({ command: roCmd, cwd: root, ui: null })).action, "allow");

    // Direct read of .approval-hmac-key blocked even with empty restricted_folders
    const fakeHome = trackTempDir("rf-hmac-home-");
    assert.ok(
      (await evaluateRestrictedFolderAccess({
        toolName: "read",
        input: { path: getApprovalHmacKeyPath(fakeHome) },
        cwd: root,
        ui: null,
        restrictedFolders: [],
        homeDir: fakeHome,
      }))?.block,
    );
  });
});

describe("tiered session + SQLite approval grants (#1416)", () => {
  it("handles Deny, cancel, Approve Once, File (session), File (persistent), and forgetApprovals", async () => {
    const fx = createGrantFixture();

    for (const choice of [CHOICE_DENY, undefined]) {
      assert.ok((await fx.evalAccess({ toolName: "read", input: { path: fx.fileA }, ui: { async select() { return choice; } } }))?.block);
    }

    // Approve Once re-prompts every time
    let oncePrompts = 0;
    const onceUi = { async select() { oncePrompts++; return CHOICE_APPROVE_ONCE; } };
    assert.equal(await fx.evalAccess({ toolName: "read", input: { path: fx.fileA }, ui: onceUi }), undefined);
    assert.equal(await fx.evalAccess({ toolName: "read", input: { path: fx.fileA }, ui: onceUi }), undefined);
    assert.equal(oncePrompts, 2);

    // Approve File (this session) caches per exact file & session only
    let sessPrompts = 0;
    let choice = CHOICE_APPROVE_FILE_SESSION;
    const sessUi = { async select() { sessPrompts++; return choice; } };
    assert.equal(await fx.evalAccess({ toolName: "read", input: { path: fx.fileA }, ui: sessUi }), undefined);
    assert.equal(await fx.evalAccess({ toolName: "read", input: { path: fx.fileA }, ui: sessUi }), undefined);
    assert.equal(sessPrompts, 1);
    choice = CHOICE_DENY;
    assert.ok((await fx.evalAccess({ toolName: "read", input: { path: fx.fileB }, ui: sessUi }))?.block);
    assert.ok((await fx.evalAccess({ toolName: "read", input: { path: fx.fileA }, sessionId: "s2", ui: sessUi }))?.block);

    // Approve File (persistent) survives across sessions
    let persPrompts = 0;
    const persUi = { async select() { persPrompts++; return CHOICE_APPROVE_FILE_PERSISTENT; } };
    assert.equal(await fx.evalAccess({ toolName: "read", input: { path: fx.fileB }, ui: persUi }), undefined);
    assert.equal(listPersistentApprovals(fx.root, fx.dbPath, fx.hmacKeyPath).length, 1);
    clearSessionApprovals();
    assert.equal(await fx.evalAccess({ toolName: "read", input: { path: fx.fileB }, sessionId: "s99", ui: persUi }), undefined);
    assert.equal(persPrompts, 1);

    // forgetApprovals clears both tiers
    addSessionApproval("s1", "file", fs.realpathSync(fx.fileA), fs.realpathSync(fx.restricted));
    const cleared = forgetApprovals(fx.root, "s1", "all", fx.dbPath);
    assert.equal(cleared.sessionCleared, 1);
    assert.equal(cleared.persistentCleared, 1);
    assert.equal(listSessionApprovals("s1").length, 0);
    assert.equal(listPersistentApprovals(fx.root, fx.dbPath, fx.hmacKeyPath).length, 0);
  });

  it("restricts directory grants to direct children, isolates ID-less contexts, and requires explicit recursive grep approval", async () => {
    const fx = createGrantFixture();
    let prompts = 0;
    let choice: string = CHOICE_APPROVE_DIR_SESSION;
    const ui = { async select() { prompts++; return choice; } };

    assert.equal(await fx.evalAccess({ toolName: "read", input: { path: fx.subChild1 }, ui }), undefined);
    assert.equal(await fx.evalAccess({ toolName: "read", input: { path: fx.subChild2 }, ui }), undefined);
    assert.equal(prompts, 1);
    choice = CHOICE_DENY;
    assert.ok((await fx.evalAccess({ toolName: "read", input: { path: fx.grandChild }, ui }))?.block);
    assert.equal(grantCoversPath({ scope: "directory", targetPath: fs.realpathSync(fx.subDir) }, fs.realpathSync(fx.subChild2)), true);
    assert.equal(grantCoversPath({ scope: "directory", targetPath: fs.realpathSync(fx.subDir) }, fs.realpathSync(fx.grandChild)), false);

    // ID-less contexts cannot store session approvals or see session choices
    assert.equal(addSessionApproval(null, "file", fx.fileA, fx.restricted), null);
    assert.equal(addSessionApproval("   ", "file", fx.fileA, fx.restricted), null);
    assert.deepEqual(listSessionApprovals(null), []);
    const offered: string[][] = [];
    assert.equal(
      await fx.evalAccess({
        toolName: "read",
        input: { path: fx.fileA },
        sessionId: null,
        ui: { async select(_t, opts) { offered.push(opts); return CHOICE_APPROVE_FILE_SESSION; } },
      }),
      undefined,
    );
    assert.ok(!offered[0]!.includes(CHOICE_APPROVE_FILE_SESSION) && !offered[0]!.includes(CHOICE_APPROVE_DIR_SESSION));
    assert.ok((await fx.evalAccess({ toolName: "read", input: { path: fx.fileA }, sessionId: null }))?.block);

    // Recursive grep ignores directory grant and offers only Deny/Once; single-file grep honors file grant
    addSessionApproval("sess-rec", "directory", fs.realpathSync(fx.restricted), fs.realpathSync(fx.restricted));
    const seen: { title: string; options: string[] }[] = [];
    const recRes = await fx.evalAccess({
      toolName: "grep",
      input: { pattern: "deep", path: fx.restricted },
      sessionId: "sess-rec",
      ui: { async select(title, options) { seen.push({ title, options }); return CHOICE_DENY; } },
    });
    assert.ok(recRes?.block);
    assert.match(seen[0]!.title, /recursive/i);
    assert.deepEqual(seen[0]!.options, [CHOICE_DENY, CHOICE_APPROVE_ONCE]);

    addSessionApproval("sess-file-grep", "file", fs.realpathSync(fx.fileA), fs.realpathSync(fx.restricted));
    assert.equal(await fx.evalAccess({ toolName: "grep", input: { pattern: "a", path: fx.fileA }, sessionId: "sess-file-grep" }), undefined);
  });

  it("rejects forged or cross-project copied SQLite HMAC rows and upgrades legacy v3 databases", async () => {
    const fxA = createGrantFixture();
    addPersistentApproval(fxA.root, "file", fs.realpathSync(fxA.fileB), fs.realpathSync(fxA.restricted), fxA.dbPath, fxA.hmacKeyPath);

    // Forged signature row is ignored and blocked
    openStateDb(fxA.dbPath)
      .prepare("INSERT INTO restricted_folder_approvals (scope, target_path, restricted_root, signature, created_at) VALUES (?, ?, ?, ?, ?)")
      .run("file", fs.realpathSync(fxA.fileA), fs.realpathSync(fxA.restricted), "0".repeat(64), new Date().toISOString());
    const valid = listPersistentApprovals(fxA.root, fxA.dbPath, fxA.hmacKeyPath);
    assert.equal(valid.length, 1);
    assert.equal(valid[0]!.targetPath, fs.realpathSync(fxA.fileB));
    assert.ok((await fxA.evalAccess({ toolName: "read", input: { path: fxA.fileA } }))?.block);

    // Legitimately signed row copied into Project B fails verification
    const projB = trackTempDir("rf-proj-b-");
    const dbPathB = path.join(projB, "state.db");
    const rowFromA = openStateDb(fxA.dbPath)
      .prepare("SELECT scope, target_path, restricted_root, signature, created_at FROM restricted_folder_approvals WHERE target_path = ?")
      .get(fs.realpathSync(fxA.fileB)) as { scope: string; target_path: string; restricted_root: string; signature: string; created_at: string };
    openStateDb(dbPathB)
      .prepare("INSERT INTO restricted_folder_approvals (scope, target_path, restricted_root, signature, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(rowFromA.scope, rowFromA.target_path, rowFromA.restricted_root, rowFromA.signature, rowFromA.created_at);
    assert.equal(listPersistentApprovals(projB, dbPathB, fxA.hmacKeyPath).length, 0);
    assert.ok(
      (await evaluateRestrictedFolderAccess({
        toolName: "read",
        input: { path: fxA.fileB },
        cwd: projB,
        ui: null,
        restrictedFolders: [fxA.restricted],
        dbPath: dbPathB,
        hmacKeyPath: fxA.hmacKeyPath,
      }))?.block,
    );

    // Legacy v3 DB upgrades cleanly
    const v3Root = trackTempDir("rf-v3-upgrade-");
    const v3Restricted = path.join(v3Root, "restricted");
    fs.mkdirSync(v3Restricted, { recursive: true });
    const v3File = path.join(v3Restricted, "a.txt");
    fs.writeFileSync(v3File, "secret");
    const v3Db = path.join(v3Root, "state.db");
    const v3Key = path.join(v3Root, ".approval-hmac-key");
    const legacy = new DatabaseSync(v3Db);
    legacy.exec(`
      CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE kv_state (store_key TEXT PRIMARY KEY, payload TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL);
      CREATE TABLE migrated_stores (store_key TEXT PRIMARY KEY, source_path TEXT NOT NULL, migrated_at TEXT NOT NULL, source_mtime_ms REAL NOT NULL DEFAULT 0, source_size INTEGER NOT NULL DEFAULT 0);
      INSERT INTO schema_version (version, applied_at) VALUES (3, '2026-01-01T00:00:00.000Z');
    `);
    legacy.close();
    addPersistentApproval(v3Root, "file", fs.realpathSync(v3File), fs.realpathSync(v3Restricted), v3Db, v3Key);
    assert.equal(listPersistentApprovals(v3Root, v3Db, v3Key).length, 1);
    const version = openStateDb(v3Db).prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number };
    assert.equal(version.v, CURRENT_SCHEMA_VERSION);
  });
});

describe("registerEnforcement integration (#1416)", () => {
  function setupEnforcementProject() {
    const cwd = trackTempDir("rf-enf-");
    setApprovalHmacKeyPathForTests(path.join(cwd, ".test-hmac-key"));
    const restricted = path.join(cwd, "secrets");
    fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    fs.mkdirSync(restricted, { recursive: true });
    const secretFile = path.join(restricted, "token.txt");
    fs.writeFileSync(secretFile, "xyz");
    fs.writeFileSync(path.join(cwd, ".pi", "pi-config-settings.json"), JSON.stringify({ restricted_folders: ["secrets"] }));
    setGlobalSettingsPath(path.join(cwd, "nonexistent-global.json"));
    clearSettingsCache();
    return { cwd, restricted, secretFile, ...createEnforcementHarness() };
  }

  it("blocks direct writes to state.db and reads of .approval-hmac-key through tool_call", async () => {
    const { cwd, callTool } = setupEnforcementProject();
    const ctx = { cwd, hasUI: false, ui: {} };
    assert.ok((await callTool({ type: "tool_call", toolName: "write", input: { path: getProjectStateDbPath(cwd), content: "" } }, ctx))?.block);
    assert.ok((await callTool({ type: "tool_call", toolName: "read", input: { path: getApprovalHmacKeyPath() } }, ctx))?.block);
  });

  it("prompts with blockedKind permission, keeps session grants across reload, drops on exit, and clears via /forget-approvals", async () => {
    const { cwd, secretFile, handlers, commands, callTool } = setupEnforcementProject();
    const seenKinds: string[] = [];
    const notifications: string[] = [];
    let nextChoice = CHOICE_APPROVE_ONCE;
    const ctx = {
      cwd,
      hasUI: true,
      sessionManager: { getSessionId: () => "sess-int" },
      ui: {
        async select(_title: string, _opts: string[], opts?: { blockedKind?: string }) {
          if (opts?.blockedKind) seenKinds.push(opts.blockedKind);
          return nextChoice;
        },
        notify(msg: string) { notifications.push(msg); },
      },
    };

    assert.equal(await callTool({ type: "tool_call", toolName: "read", input: { path: secretFile } }, ctx), undefined);
    assert.deepEqual(seenKinds, ["permission"]);

    // Session grant survives reload and clears on exit
    nextChoice = CHOICE_APPROVE_DIR_SESSION;
    assert.equal(await callTool({ type: "tool_call", toolName: "read", input: { path: secretFile } }, ctx), undefined);
    assert.equal(listSessionApprovals("sess-int").length, 1);
    for (const h of handlers.get("session_shutdown") ?? []) await h({ reason: "reload" }, ctx);
    assert.equal(listSessionApprovals("sess-int").length, 1);
    for (const h of handlers.get("session_shutdown") ?? []) await h({ reason: "exit" }, ctx);
    assert.equal(listSessionApprovals("sess-int").length, 0);

    // Persistent grant cleared by /forget-approvals
    nextChoice = CHOICE_APPROVE_FILE_PERSISTENT;
    assert.equal(await callTool({ type: "tool_call", toolName: "read", input: { path: secretFile } }, ctx), undefined);
    assert.equal(listPersistentApprovals(cwd).length, 1);

    await commands.get("forget-approvals")!.handler("", ctx);
    assert.equal(listPersistentApprovals(cwd).length, 0);
    assert.ok(notifications.some((m) => m.includes("Cleared 0 session approval(s) and 1 persistent approval(s)")));
    assert.ok((await callTool({ type: "tool_call", toolName: "read", input: { path: secretFile } }, { cwd, hasUI: false, ui: {} }))?.block);
  });
});

describe("Pi 1.11.0 path normalization & read-side fallback candidates (#2026)", () => {
  it("normalizeToolPath preserves leading @ and Unicode spaces while trimming outer ASCII whitespace", () => {
    const cases: Array<[string, string]> = [
      ["@types/global.d.ts", "@types/global.d.ts"],
      ["@.pi/pi-config-settings.json", "@.pi/pi-config-settings.json"],
      ["my\u00A0file.txt", "my\u00A0file.txt"],
      ["  @types/global.d.ts  ", "@types/global.d.ts"],
      [" \t my\u00A0file.txt \n ", "my\u00A0file.txt"],
    ];
    for (const [input, expected] of cases) {
      assert.equal(normalizeToolPath(input), expected, JSON.stringify(input));
    }
  });

  it("expandReadToolPathCandidates returns a single element for plain ASCII and @-prefixed paths", () => {
    assert.deepEqual(expandReadToolPathCandidates("src/index.ts"), ["src/index.ts"]);
    assert.deepEqual(expandReadToolPathCandidates("@types/global.d.ts"), ["@types/global.d.ts"]);
  });

  it("expandReadToolPathCandidates orders literal Unicode-spaced path before ASCII-space fallback", () => {
    assert.deepEqual(expandReadToolPathCandidates("my\u00A0secrets/k.txt"), [
      "my\u00A0secrets/k.txt",
      "my secrets/k.txt",
    ]);
  });

  it("expandReadToolPathCandidates includes macOS spelling variants in deterministic lookup order", () => {
    const cases: Array<[string, string[]]> = [
      ["Screenshot 10 AM.png", ["Screenshot 10 AM.png", "Screenshot 10\u202FAM.png"]],
      ["O'Brien.txt", ["O'Brien.txt", "O\u2019Brien.txt"]],
      ["caf\u00E9.txt", ["caf\u00E9.txt", "cafe\u0301.txt"]],
      [
        "caf\u00E9's.txt",
        ["caf\u00E9's.txt", "cafe\u0301's.txt", "caf\u00E9\u2019s.txt", "cafe\u0301\u2019s.txt"],
      ],
    ];
    for (const [input, expected] of cases) {
      assert.deepEqual(expandReadToolPathCandidates(input), expected, JSON.stringify(input));
    }
  });

  it("expandReadToolPathCandidates remains pure and deterministic regardless of filesystem state", () => {
    const dir = trackTempDir("rf-candidates-");
    const unicodeDir = path.join(dir, "my\u00A0secrets");
    fs.mkdirSync(unicodeDir, { recursive: true });
    const literalFile = path.join(unicodeDir, "exists.txt");
    fs.writeFileSync(literalFile, "literal");
    const danglingLink = path.join(unicodeDir, "dangling.txt");
    fs.symlinkSync(path.join(dir, "nonexistent-target.txt"), danglingLink);

    assert.deepEqual(expandReadToolPathCandidates(literalFile), [
      literalFile,
      literalFile.replace(/\u00A0/g, " "),
    ]);
    assert.deepEqual(expandReadToolPathCandidates(danglingLink), [
      danglingLink,
      danglingLink.replace(/\u00A0/g, " "),
    ]);
    assert.deepEqual(expandReadToolPathCandidates("my\u00A0secrets/exists.txt"), [
      "my\u00A0secrets/exists.txt",
      "my secrets/exists.txt",
    ]);
  });

  function createPi1110Fixture() {
    const root = trackTempDir("rf-2026-");
    return {
      root,
      dbPath: path.join(root, "state.db"),
      hmacKeyPath: path.join(root, ".approval-hmac-key"),
    };
  }

  it("blocks read, edit, ls, grep, and find via Unicode-space fallback to restricted folder even with literal file or dangling symlink (TOCTOU-safe)", async () => {
    const { root, dbPath, hmacKeyPath } = createPi1110Fixture();
    const asciiDir = path.join(root, "my secrets");
    fs.mkdirSync(asciiDir, { recursive: true });
    fs.writeFileSync(path.join(asciiDir, "k.txt"), "secret");

    const calls = [
      { toolName: "read", input: { path: "my\u00A0secrets/k.txt" } },
      { toolName: "edit", input: { path: "my\u00A0secrets/k.txt" } },
      { toolName: "ls", input: { path: "my\u00A0secrets" } },
      { toolName: "grep", input: { pattern: "secret", path: "my\u00A0secrets" } },
      { toolName: "find", input: { pattern: "*.txt", path: "my\u00A0secrets" } },
    ];

    // Missing literal Unicode-spaced path
    for (const call of calls) {
      const res = await evaluateRestrictedFolderAccess({
        ...call,
        cwd: root,
        ui: null,
        restrictedFolders: [asciiDir],
        dbPath,
        hmacKeyPath,
      });
      assert.ok(res?.block, `${call.toolName} via Unicode-space fallback must be blocked`);
    }

    // Existing literal file at my\u00A0secrets/k.txt must NOT bypass fallback check
    const unicodeDir = path.join(root, "my\u00A0secrets");
    const literalFile = path.join(unicodeDir, "k.txt");
    fs.mkdirSync(unicodeDir, { recursive: true });
    fs.writeFileSync(literalFile, "decoy");
    for (const call of calls) {
      const res = await evaluateRestrictedFolderAccess({
        ...call,
        cwd: root,
        ui: null,
        restrictedFolders: [asciiDir],
        dbPath,
        hmacKeyPath,
      });
      assert.ok(res?.block, `${call.toolName} with literal decoy file must remain blocked (TOCTOU-safe)`);
    }

    // Dangling symlink at my\u00A0secrets/k.txt must NOT bypass fallback check
    fs.unlinkSync(literalFile);
    fs.symlinkSync(path.join(root, "missing-target"), literalFile);
    for (const call of calls) {
      const res = await evaluateRestrictedFolderAccess({
        ...call,
        cwd: root,
        ui: null,
        restrictedFolders: [asciiDir],
        dbPath,
        hmacKeyPath,
      });
      assert.ok(res?.block, `${call.toolName} with dangling symlink at literal path must remain blocked (TOCTOU-safe)`);
    }
  });

  it("blocks read when macOS AM/PM narrow-NBSP fallback targets a restricted folder", async () => {
    const { root, dbPath, hmacKeyPath } = createPi1110Fixture();
    const amPmDir = path.join(root, "shot 10\u202FAM.d");
    fs.mkdirSync(amPmDir, { recursive: true });
    fs.writeFileSync(path.join(amPmDir, "secret.txt"), "screenshot-secret");

    const amPmRes = await evaluateRestrictedFolderAccess({
      toolName: "read",
      input: { path: "shot 10 AM.d/secret.txt" },
      cwd: root,
      ui: null,
      restrictedFolders: [amPmDir],
      dbPath,
      hmacKeyPath,
    });
    assert.ok(amPmRes?.block, "read via macOS AM/PM narrow-NBSP fallback must be blocked");
  });

  it("blocks write and read targeting a literal Unicode-spaced restricted folder", async () => {
    const { root, dbPath, hmacKeyPath } = createPi1110Fixture();
    const unicodeDir = path.join(root, "my\u00A0secrets");
    fs.mkdirSync(unicodeDir, { recursive: true });

    for (const toolName of ["write", "read"]) {
      const res = await evaluateRestrictedFolderAccess({
        toolName,
        input: { path: "my\u00A0secrets/k.txt" },
        cwd: root,
        ui: null,
        restrictedFolders: [unicodeDir],
        dbPath,
        hmacKeyPath,
      });
      assert.ok(res?.block, `${toolName} targeting literal Unicode-spaced restricted folder must be blocked`);
    }
  });

  it("allows write to a literal Unicode-spaced path when only ASCII-spaced folder is restricted", async () => {
    const { root, dbPath, hmacKeyPath } = createPi1110Fixture();
    const asciiDir = path.join(root, "my secrets");
    fs.mkdirSync(asciiDir, { recursive: true });

    assert.equal(
      await evaluateRestrictedFolderAccess({
        toolName: "write",
        input: { path: "my\u00A0secrets/k.txt" },
        cwd: root,
        ui: null,
        restrictedFolders: [asciiDir],
        dbPath,
        hmacKeyPath,
      }),
      undefined,
    );
  });

  it("allows benign Unicode-spaced workspace reads when an unrelated ASCII-spaced folder is restricted", async () => {
    const { root, dbPath, hmacKeyPath } = createPi1110Fixture();
    const asciiDir = path.join(root, "my secrets");
    const notesDir = path.join(root, "my\u00A0notes");
    fs.mkdirSync(asciiDir, { recursive: true });
    fs.mkdirSync(notesDir, { recursive: true });
    fs.writeFileSync(path.join(notesDir, "benign.txt"), "ok");

    assert.equal(
      await evaluateRestrictedFolderAccess({
        toolName: "read",
        input: { path: "my\u00A0notes/benign.txt" },
        cwd: root,
        ui: null,
        restrictedFolders: [asciiDir],
        dbPath,
        hmacKeyPath,
      }),
      undefined,
    );
  });

  it("allows @types/global.d.ts when only types is restricted and blocks it when @types is restricted", async () => {
    const { root, dbPath, hmacKeyPath } = createPi1110Fixture();
    const typesDir = path.join(root, "types");
    const atTypesDir = path.join(root, "@types");
    fs.mkdirSync(typesDir, { recursive: true });
    fs.mkdirSync(atTypesDir, { recursive: true });
    fs.writeFileSync(path.join(atTypesDir, "global.d.ts"), "export {};");

    for (const toolName of ["read", "write"]) {
      assert.equal(
        await evaluateRestrictedFolderAccess({
          toolName,
          input: { path: "@types/global.d.ts" },
          cwd: root,
          ui: null,
          restrictedFolders: [typesDir],
          dbPath,
          hmacKeyPath,
        }),
        undefined,
        `${toolName} @types/global.d.ts should be allowed when only types is restricted`,
      );
      const blocked = await evaluateRestrictedFolderAccess({
        toolName,
        input: { path: "@types/global.d.ts" },
        cwd: root,
        ui: null,
        restrictedFolders: [atTypesDir],
        dbPath,
        hmacKeyPath,
      });
      assert.ok(blocked?.block, `${toolName} @types/global.d.ts must be blocked when @types is restricted`);
    }
  });

  it("extractToolTargets emits read_tool_path_candidates_expanded debug logs only for multi-candidate read-side tools", () => {
    const root = trackTempDir("rf-2026-log-");
    const debugEntries: Array<{ event: unknown; meta: unknown }> = [];
    const mockLog = {
      debug(event?: unknown, meta?: unknown) {
        debugEntries.push({ event, meta });
      },
      info() {},
      warn() {},
      error() {},
      isDebugEnabled: () => true,
    };

    const expandedCalls: Array<{ toolName: string; input: Record<string, unknown> }> = [
      { toolName: "read", input: { path: "my\u00A0secrets/k.txt" } },
      { toolName: "edit", input: { path: "my\u00A0secrets/k.txt" } },
      { toolName: "ls", input: { path: "my\u00A0secrets" } },
      { toolName: "grep", input: { pattern: "secret", path: "my\u00A0secrets" } },
      { toolName: "find", input: { pattern: "*.txt", path: "my\u00A0secrets" } },
    ];
    for (const { toolName, input } of expandedCalls) {
      debugEntries.length = 0;
      extractToolTargets(toolName, input, root, undefined, [], undefined, mockLog);
      assert.deepEqual(
        debugEntries.filter((e) => e.event === "read_tool_path_candidates_expanded"),
        [{ event: "read_tool_path_candidates_expanded", meta: { toolName, candidateCount: 2 } }],
        `${toolName} with Unicode-spaced path must log read_tool_path_candidates_expanded`,
      );
    }

    const nonExpandedCalls: Array<{ toolName: string; input: Record<string, unknown> }> = [
      { toolName: "read", input: { path: "src/index.ts" } },
      { toolName: "read", input: { path: "@types/global.d.ts" } },
      { toolName: "write", input: { path: "my\u00A0secrets/k.txt" } },
    ];
    for (const { toolName, input } of nonExpandedCalls) {
      debugEntries.length = 0;
      extractToolTargets(toolName, input, root, undefined, [], undefined, mockLog);
      assert.equal(
        debugEntries.filter((e) => e.event === "read_tool_path_candidates_expanded").length,
        0,
        `${toolName} (${String(input.path)}) must not log read_tool_path_candidates_expanded`,
      );
    }
  });
});

import {
  authorizeInteractiveTuiSettingsMutation,
  authorizePidashServerBrowserRelay,
  mutateSetting,
  mutateSettingsTransaction,
  writeAuthorizedSettingsFile,
  type SettingsMutationProof,
} from "../../../extensions/orchestrator/settings-authority.js";
import { applySetting as rawApplySetting } from "../../../extensions/pidash/browser-ops.js";
import type {
  SettingMutation,
  SettingsScope,
  UpdateSettingOptions,
  UpdateSettingResult,
} from "../../../extensions/orchestrator/project-settings.js";

/** Mint a real interactive-TUI SettingsMutationProof for test setup/assertions. */
export function testTuiSettingsProof(source = "test"): SettingsMutationProof {
  const auth = authorizeInteractiveTuiSettingsMutation({ hasUI: true, mode: "tui" }, source, {});
  if (!auth.ok) throw new Error(`Failed to mint test settings proof: ${auth.error}`);
  return auth.proof;
}

/** Mint a real PiDash browser-UI SettingsMutationProof for test setup/assertions. */
export function testPidashBrowserProof(source = "pidash-test"): SettingsMutationProof {
  const auth = authorizePidashServerBrowserRelay({ hasValidOrigin: true, hasValidUiSession: true, env: {}, source });
  if (!auth.ok) throw new Error(`Failed to mint test browser proof: ${auth.error}`);
  return auth.proof;
}

/** Authorized single-setting mutation helper for existing test suites. */
export function testMutateSetting(
  cwd: string,
  scope: SettingsScope,
  key: string,
  value: unknown,
  options?: UpdateSettingOptions,
): UpdateSettingResult {
  return mutateSetting(testTuiSettingsProof(), cwd, scope, key, value, options);
}

/** Authorized transactional settings-mutation helper for existing test suites. */
export function testMutateSettingsTransaction(
  cwd: string,
  scope: SettingsScope,
  mutations: readonly SettingMutation[],
  options?: { dedupeBackup?: boolean; expectedFilePath?: string; expectedRealPath?: string },
): UpdateSettingResult {
  return mutateSettingsTransaction(testTuiSettingsProof(), cwd, scope, mutations, options);
}

/** Authorized raw settings-file writer for low-level persistence tests only. */
export function testWriteSettingsFile(
  filePath: string,
  data: Record<string, unknown>,
  options?: { dedupeBackup?: boolean; changedKey?: string; scope?: SettingsScope; cwd?: string; lockHeld?: boolean },
): void {
  writeAuthorizedSettingsFile(testTuiSettingsProof(), filePath, data, options);
}

/** Authorized `applySetting` helper for existing PiDash browser-ops test suites. */
export function testApplySetting(
  cwd: string,
  scope: unknown,
  key: string,
  value: unknown,
  opts?: { pairedValue?: unknown },
): { ok: boolean; error?: string; clearedPairedKey?: string; updatedPairedKey?: string } {
  return rawApplySetting(cwd, scope, key, value, {
    proof: testTuiSettingsProof("pidash-test"),
    ...opts,
  });
}

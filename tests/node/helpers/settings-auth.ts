import {
  authorizeInteractiveTuiSettingsMutation,
  mutateSetting,
  type SettingsMutationProof,
} from "../../../extensions/orchestrator/settings-authority.js";
import { applySetting as rawApplySetting } from "../../../extensions/pidash/browser-ops.js";
import type {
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

/** Authorized `applySetting` helper for existing PiDash browser-ops test suites. */
export function testApplySetting(
  cwd: string,
  scope: unknown,
  key: string,
  value: unknown,
): { ok: boolean; error?: string } {
  return rawApplySetting(cwd, scope, key, value, { proof: testTuiSettingsProof("pidash-test") });
}

/**
 * Pure browser voice-note recording helpers for PiDash InputBar (#1844).
 */

export const PREFERRED_VOICE_MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/ogg",
  "audio/mp4",
] as const;

export const ALLOWED_UPLOAD_VOICE_MIMES = new Set(["audio/webm", "audio/ogg", "audio/mp4"]);

export const MAX_VOICE_DURATION_SEC = 300;

export function pickSupportedVoiceMimeType(
  isTypeSupported?: (mimeType: string) => boolean,
): string | null {
  if (typeof isTypeSupported !== "function") return null;
  for (const candidate of PREFERRED_VOICE_MIME_TYPES) {
    try {
      if (isTypeSupported(candidate)) return candidate;
    } catch {
      // Ignore browser-specific MediaRecorder.isTypeSupported errors and try next candidate.
    }
  }
  return null;
}

export function normalizeBaseAudioMime(raw: string | undefined | null): string {
  if (typeof raw !== "string") return "";
  return raw.split(";")[0]?.trim().toLowerCase() ?? "";
}

export function resolveVoiceUploadMimeType(
  blobType?: string | null,
  recorderMimeType?: string | null,
  selectedMimeType?: string | null,
): string {
  for (const candidate of [blobType, recorderMimeType, selectedMimeType]) {
    const normalized = normalizeBaseAudioMime(candidate);
    if (ALLOWED_UPLOAD_VOICE_MIMES.has(normalized)) return normalized;
  }
  return "audio/webm";
}

export interface VoiceCapabilityState {
  visible: boolean;
  enabled: boolean;
}

/**
 * Mic button is visible and enabled ONLY when STT is configured with a live
 * auth token AND the browser exposes both `getUserMedia` and `MediaRecorder`.
 * Gracefully hidden whenever STT is unconfigured or recording is unsupported.
 */
export function getVoiceCapabilityState(opts: {
  voiceInputEnabled: boolean;
  hasMediaDevices: boolean;
  hasMediaRecorder: boolean;
}): VoiceCapabilityState {
  if (!opts.voiceInputEnabled || !opts.hasMediaDevices || !opts.hasMediaRecorder) {
    return { visible: false, enabled: false };
  }
  return { visible: true, enabled: true };
}

/**
 * Clamp elapsed recording duration in milliseconds into `[0, maxDurationSec]`
 * using floor semantics so recordings auto-stopped at the 5-minute mark are
 * never discarded by timer jitter or rounding up to 301s.
 */
export function clampVoiceDurationSec(
  elapsedMs: number,
  maxDurationSec = MAX_VOICE_DURATION_SEC,
): number {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return 0;
  return Math.min(maxDurationSec, Math.floor(elapsedMs / 1000));
}

export function formatVoiceDuration(totalSeconds: number): string {
  const safe = Number.isFinite(totalSeconds) && totalSeconds > 0 ? Math.floor(totalSeconds) : 0;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export function insertTranscriptIntoPrompt(
  currentValue: string,
  transcript: string,
  selectionStart?: number | null,
  selectionEnd?: number | null,
): { value: string; cursorPos: number } {
  const clean = transcript.trim();
  if (!clean) {
    const pos = typeof selectionEnd === "number" ? selectionEnd : currentValue.length;
    return { value: currentValue, cursorPos: pos };
  }
  const len = currentValue.length;
  const start =
    typeof selectionStart === "number" && Number.isFinite(selectionStart)
      ? Math.max(0, Math.min(len, selectionStart))
      : len;
  const end =
    typeof selectionEnd === "number" && Number.isFinite(selectionEnd)
      ? Math.max(start, Math.min(len, selectionEnd))
      : start;

  const before = currentValue.slice(0, start);
  const after = currentValue.slice(end);
  const padBefore = before.length > 0 && !/\s$/.test(before) ? " " : "";
  const padAfter = after.length > 0 && !/^\s/.test(after) ? " " : "";
  const value = `${before}${padBefore}${clean}${padAfter}${after}`;
  const cursorPos = before.length + padBefore.length + clean.length;
  return { value, cursorPos };
}

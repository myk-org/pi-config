import { useRef, useCallback, useState, useEffect, useMemo, type ReactNode } from "react";
import { Button } from "@ui/button";
import { ArrowUp, Square, Paperclip, Mic, X, Check, Loader2 } from "lucide-react";
import { createLogger } from "@/lib/create-logger";
import {
  clampVoiceDurationSec,
  formatVoiceDuration,
  getVoiceCapabilityState,
  insertTranscriptIntoPrompt,
  MAX_VOICE_DURATION_SEC,
  pickSupportedVoiceMimeType,
  resolveVoiceUploadMimeType,
} from "@/lib/voice-input";

const log = createLogger("InputBar");

interface Props {
  sessionId?: string;
  disabled: boolean;
  streaming?: boolean;
  readOnly?: boolean;
  readOnlyLabel?: string;
  voiceInputEnabled?: boolean;
  voiceAuthToken?: string | null;
  onJumpToParent?: () => void;
  onSend: (text: string, images?: Array<{ data: string; mimeType: string; filename: string }>) => void;
  onAbort?: () => void;
  commands?: Array<{ name: string; description: string }>;
  /** Model, thinking, context and limits, shown next to the send button. */
  controls?: ReactNode;
}

export function InputBar({ sessionId, disabled, streaming, readOnly, readOnlyLabel, voiceInputEnabled = false, voiceAuthToken = null, onJumpToParent, onSend, onAbort, commands = [], controls }: Props) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [pendingFiles, setPendingFiles] = useState<Array<{ data: string; mimeType: string; filename: string; preview?: string }>>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [suggestions, setSuggestions] = useState<Array<{ name: string; description: string }>>([]);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [history, setHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState(-1);
  const [savedInput, setSavedInput] = useState("");
  const [voiceState, setVoiceState] = useState<"idle" | "requesting" | "recording" | "transcribing">("idle");
  const [recordSec, setRecordSec] = useState(0);
  const [voiceError, setVoiceError] = useState<string | null>(null);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const voiceChunksRef = useRef<Blob[]>([]);
  const voiceCancelledRef = useRef(false);
  const voiceStartingRef = useRef(false);
  const voiceTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const voiceAutoStopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const voiceStartedAtRef = useRef<number>(0);
  const voiceStoppedAtRef = useRef<number>(0);
  const voiceAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const activeSessionIdRef = useRef(sessionId);
  activeSessionIdRef.current = sessionId;

  const voiceCapability = useMemo(() => {
    const hasMediaDevices =
      typeof navigator !== "undefined" &&
      typeof navigator.mediaDevices?.getUserMedia === "function";
    const hasMediaRecorder = typeof MediaRecorder !== "undefined";
    return getVoiceCapabilityState({
      voiceInputEnabled: voiceInputEnabled && Boolean(voiceAuthToken),
      hasMediaDevices,
      hasMediaRecorder,
    });
  }, [voiceInputEnabled, voiceAuthToken]);

  useEffect(() => {
    if (!voiceError) return;
    const t = setTimeout(() => setVoiceError(null), 6000);
    return () => clearTimeout(t);
  }, [voiceError]);

  const stopVoiceMedia = useCallback(() => {
    if (voiceTimerRef.current !== null) {
      clearInterval(voiceTimerRef.current);
      voiceTimerRef.current = null;
    }
    if (voiceAutoStopTimerRef.current !== null) {
      clearTimeout(voiceAutoStopTimerRef.current);
      voiceAutoStopTimerRef.current = null;
    }
    const stream = mediaStreamRef.current;
    mediaStreamRef.current = null;
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore track stop errors
        }
      }
    }
  }, []);

  const cancelVoiceRecording = useCallback(() => {
    voiceCancelledRef.current = true;
    voiceStartingRef.current = false;
    voiceStoppedAtRef.current = 0;
    const recorder = mediaRecorderRef.current;
    mediaRecorderRef.current = null;
    if (recorder && recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {
        // ignore recorder stop errors
      }
    }
    stopVoiceMedia();
    voiceChunksRef.current = [];
    setRecordSec(0);
    setVoiceState("idle");
  }, [stopVoiceMedia]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      voiceCancelledRef.current = true;
      voiceStartingRef.current = false;
      voiceAbortRef.current?.abort();
      voiceAbortRef.current = null;
      const recorder = mediaRecorderRef.current;
      mediaRecorderRef.current = null;
      if (recorder && recorder.state !== "inactive") {
        try {
          recorder.stop();
        } catch {
          // ignore cleanup stop errors
        }
      }
      stopVoiceMedia();
    };
  }, [stopVoiceMedia]);

  useEffect(() => {
    if (disabled && (voiceState === "requesting" || voiceState === "recording")) {
      cancelVoiceRecording();
    }
  }, [disabled, voiceState, cancelVoiceRecording]);

  // Cancel active recording and discard in-flight transcription when switching sessions.
  const prevSessionIdRef = useRef(sessionId);
  useEffect(() => {
    if (prevSessionIdRef.current === sessionId) return;
    prevSessionIdRef.current = sessionId;
    voiceAbortRef.current?.abort();
    voiceAbortRef.current = null;
    cancelVoiceRecording();
    setVoiceError(null);
  }, [sessionId, cancelVoiceRecording]);

  const handleSend = useCallback(() => {
    const text = ref.current?.value.trim();
    if (!text && pendingFiles.length === 0) return;
    if (text) {
      setHistory((prev) => [text, ...prev.filter(h => h !== text)].slice(0, 50));
    }
    setHistoryIdx(-1);
    onSend(text || "", pendingFiles.length > 0 ? pendingFiles.map(({ data, mimeType, filename }) => ({ data, mimeType, filename })) : undefined);
    setPendingFiles([]);
    if (ref.current) {
      ref.current.value = "";
      ref.current.style.height = "auto";
    }
    setShowSuggestions(false);
  }, [onSend, pendingFiles]);

  const autoResize = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 200) + "px";
  }, []);

  const handleFiles = useCallback((files: FileList | null) => {
    if (!files) return;
    Array.from(files).forEach(file => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = reader.result as string;
        if (file.type.startsWith("image/")) {
          // Image: extract base64 data
          const base64 = result.split(",")[1];
          setPendingFiles(prev => [...prev, {
            data: base64,
            mimeType: file.type,
            filename: file.name,
            preview: result, // data URL for preview
          }]);
        } else {
          // Text file: read as text and add to textarea
          const textReader = new FileReader();
          textReader.onload = () => {
            const text = textReader.result as string;
            if (ref.current) {
              const existing = ref.current.value;
              ref.current.value = existing + (existing ? "\n\n" : "") + `--- ${file.name} ---\n${text}`;
              autoResize();
            }
          };
          textReader.readAsText(file);
        }
      };
      reader.readAsDataURL(file);
    });
  }, [autoResize]);

  const updateSuggestions = useCallback(() => {
    const text = ref.current?.value || "";
    if (text.startsWith("/") && !text.includes(" ")) {
      const query = text.slice(1).toLowerCase();
      const filtered = commands.filter(c => c.name.toLowerCase().includes(query));
      setSuggestions(filtered.slice(0, 10));
      setShowSuggestions(filtered.length > 0);
      setSelectedIdx(0);
    } else {
      setShowSuggestions(false);
    }
  }, [commands]);

  const suggestionsRef = useRef<HTMLDivElement>(null);

  const selectSuggestion = useCallback((cmd: { name: string; description: string }) => {
    if (ref.current) {
      ref.current.value = `/${cmd.name} `;
      ref.current.focus();
    }
    setShowSuggestions(false);
  }, []);

  // Scroll selected suggestion into view
  useEffect(() => {
    if (!showSuggestions || !suggestionsRef.current) return;
    const el = suggestionsRef.current.children[selectedIdx] as HTMLElement;
    if (el) el.scrollIntoView({ block: "nearest" });
  }, [selectedIdx, showSuggestions]);

  const uploadVoiceBlob = useCallback(async (
    blob: Blob,
    mimeType: string,
    durationSec: number,
    originSessionId: string | undefined,
    token: string,
  ) => {
    voiceAbortRef.current?.abort();
    const controller = new AbortController();
    voiceAbortRef.current = controller;
    try {
      const res = await fetch("/api/voice/transcribe", {
        method: "POST",
        headers: {
          "Content-Type": mimeType,
          "X-Voice-Duration-Sec": String(durationSec),
          "X-Pidash-Voice-Token": token,
        },
        body: blob,
        signal: controller.signal,
      });
      let payload: { ok?: boolean; transcript?: string; error?: string } | null = null;
      try {
        payload = (await res.json()) as { ok?: boolean; transcript?: string; error?: string };
      } catch {
        payload = null;
      }
      if (!mountedRef.current || activeSessionIdRef.current !== originSessionId) return;
      if (!res.ok || !payload?.ok || typeof payload.transcript !== "string" || !payload.transcript.trim()) {
        const message = payload?.error || `Voice transcription failed (HTTP ${res.status}).`;
        log.warn("voice transcription failed", { status: res.status });
        setVoiceError(message);
        return;
      }
      if (ref.current) {
        const { value, cursorPos } = insertTranscriptIntoPrompt(
          ref.current.value,
          payload.transcript,
          ref.current.selectionStart,
          ref.current.selectionEnd,
        );
        ref.current.value = value;
        autoResize();
        updateSuggestions();
        ref.current.focus();
        try {
          ref.current.setSelectionRange(cursorPos, cursorPos);
        } catch {
          // ignore selection range errors on unsupported environments
        }
      }
    } catch (err) {
      if ((err as { name?: string })?.name === "AbortError") return;
      if (!mountedRef.current || activeSessionIdRef.current !== originSessionId) return;
      log.warn("voice transcription request error", { error: String(err) });
      setVoiceError("Voice transcription failed. Check your connection and try again.");
    } finally {
      if (voiceAbortRef.current === controller) {
        voiceAbortRef.current = null;
      }
      if (mountedRef.current && activeSessionIdRef.current === originSessionId) {
        setVoiceState("idle");
      }
    }
  }, [autoResize, updateSuggestions]);

  const stopAndTranscribe = useCallback(() => {
    voiceCancelledRef.current = false;
    if (voiceStoppedAtRef.current === 0) {
      voiceStoppedAtRef.current = Date.now();
    }
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch (err) {
        log.warn("failed to stop media recorder", { error: String(err) });
        stopVoiceMedia();
        setVoiceState("idle");
      }
    } else {
      stopVoiceMedia();
      setVoiceState("idle");
    }
  }, [stopVoiceMedia]);

  const startVoiceRecording = useCallback(async () => {
    if (disabled || !voiceCapability.enabled || !voiceAuthToken || voiceState !== "idle" || voiceStartingRef.current) {
      return;
    }
    voiceStartingRef.current = true;
    const originSessionId = activeSessionIdRef.current;
    const authToken = voiceAuthToken;
    setVoiceError(null);
    setVoiceState("requesting");
    voiceChunksRef.current = [];
    voiceCancelledRef.current = false;
    voiceStoppedAtRef.current = 0;

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (
        !mountedRef.current ||
        disabledRef.current ||
        voiceCancelledRef.current ||
        activeSessionIdRef.current !== originSessionId
      ) {
        for (const track of stream.getTracks()) track.stop();
        voiceStartingRef.current = false;
        if (mountedRef.current) setVoiceState("idle");
        return;
      }
      mediaStreamRef.current = stream;
      const selectedMime = pickSupportedVoiceMimeType((mime) =>
        typeof MediaRecorder.isTypeSupported === "function" && MediaRecorder.isTypeSupported(mime),
      );
      const recorder = selectedMime
        ? new MediaRecorder(stream, { mimeType: selectedMime })
        : new MediaRecorder(stream);
      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (event: BlobEvent) => {
        if (event.data && event.data.size > 0) {
          voiceChunksRef.current.push(event.data);
        }
        if (
          recorder.state === "recording" &&
          Date.now() - voiceStartedAtRef.current >= MAX_VOICE_DURATION_SEC * 1000
        ) {
          stopAndTranscribe();
        }
      };

      recorder.onerror = () => {
        log.warn("MediaRecorder error during recording");
        voiceStartingRef.current = false;
        stopVoiceMedia();
        mediaRecorderRef.current = null;
        voiceChunksRef.current = [];
        if (mountedRef.current && activeSessionIdRef.current === originSessionId) {
          setRecordSec(0);
          setVoiceState("idle");
          setVoiceError("Microphone recording failed.");
        }
      };

      recorder.onstop = () => {
        const stopTs = voiceStoppedAtRef.current || Date.now();
        const elapsedSec = clampVoiceDurationSec(stopTs - voiceStartedAtRef.current);
        voiceStoppedAtRef.current = 0;
        const recorderMime = recorder.mimeType;
        mediaRecorderRef.current = null;
        stopVoiceMedia();
        const chunks = voiceChunksRef.current;
        voiceChunksRef.current = [];

        if (
          voiceCancelledRef.current ||
          !mountedRef.current ||
          activeSessionIdRef.current !== originSessionId
        ) {
          if (mountedRef.current && activeSessionIdRef.current === originSessionId) {
            setRecordSec(0);
            setVoiceState("idle");
          }
          return;
        }

        const firstChunkType = chunks[0]?.type;
        const uploadMime = resolveVoiceUploadMimeType(firstChunkType, recorderMime, selectedMime);
        const blob = new Blob(chunks, { type: uploadMime });
        setRecordSec(0);
        if (blob.size === 0) {
          setVoiceState("idle");
          setVoiceError("Audio recording is empty.");
          return;
        }
        setVoiceState("transcribing");
        void uploadVoiceBlob(blob, uploadMime, elapsedSec, originSessionId, authToken);
      };

      voiceStartedAtRef.current = Date.now();
      voiceStartingRef.current = false;
      setRecordSec(0);
      setVoiceState("recording");
      recorder.start(1000);

      voiceAutoStopTimerRef.current = setTimeout(() => {
        stopAndTranscribe();
      }, MAX_VOICE_DURATION_SEC * 1000);

      voiceTimerRef.current = setInterval(() => {
        const elapsed = clampVoiceDurationSec(Date.now() - voiceStartedAtRef.current);
        setRecordSec(elapsed);
        if (Date.now() - voiceStartedAtRef.current >= MAX_VOICE_DURATION_SEC * 1000) {
          stopAndTranscribe();
        }
      }, 1000);
    } catch (err) {
      voiceStartingRef.current = false;
      stopVoiceMedia();
      const name = (err as { name?: string })?.name || "";
      log.warn("microphone access failed", { name, error: String(err) });
      if (mountedRef.current && activeSessionIdRef.current === originSessionId) {
        setVoiceState("idle");
        if (name === "NotAllowedError" || name === "PermissionDeniedError") {
          setVoiceError("Microphone permission denied.");
        } else if (name === "NotFoundError") {
          setVoiceError("No microphone device found.");
        } else {
          setVoiceError("Could not start microphone recording.");
        }
      }
    }
  }, [disabled, voiceCapability.enabled, voiceAuthToken, voiceState, stopVoiceMedia, stopAndTranscribe, uploadVoiceBlob]);

  if (readOnly) {
    return (
      <div
        data-testid="subagent-readonly-banner"
        className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border bg-card px-4 py-2.5 text-xs text-muted-foreground min-w-0 shrink-0"
      >
        <span className="flex items-center gap-1.5 min-w-0 truncate">
          <span aria-hidden="true" className="text-amber-500 dark:text-amber-400 shrink-0">⚡</span>
          <span className="truncate">{readOnlyLabel || "Subagent session (read-only)"}</span>
        </span>
        {controls}
        {onJumpToParent && (
          <Button variant="ghost" size="sm" className="h-6 px-2 text-xs shrink-0" onClick={onJumpToParent}>
            Back to parent
          </Button>
        )}
      </div>
    );
  }

  return (
    <div className="relative rounded-[17px] border border-border bg-card shadow-sm focus-within:border-muted-foreground/60">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="image/*,.txt,.log,.md,.json,.yaml,.yml,.toml,.csv,.xml,.html,.css,.js,.ts,.py,.sh,.go,.java,.rs,.rb,.c,.cpp,.h,.hpp"
        className="hidden"
        onChange={(e) => { handleFiles(e.target.files); e.target.value = ""; }}
      />
      {showSuggestions && suggestions.length > 0 && (
        <div ref={suggestionsRef} className="absolute bottom-full left-0 right-0 mb-2 bg-popover border border-border rounded-xl shadow-xl py-1 max-h-60 overflow-y-auto z-50">
          {suggestions.map((cmd, i) => (
            <button
              key={cmd.name}
              className={`w-full text-left px-3 py-1.5 hover:bg-accent transition-colors ${i === selectedIdx ? "bg-accent" : ""}`}
              onMouseDown={(e) => { e.preventDefault(); selectSuggestion(cmd); }}
            >
              <span className="text-sm font-mono text-foreground">/{cmd.name}</span>
              {cmd.description && <span className="text-xs text-muted-foreground ml-2">{cmd.description}</span>}
            </button>
          ))}
        </div>
      )}
      {pendingFiles.length > 0 && (
        <div className="flex gap-2 px-3 pt-3 flex-wrap">
          {pendingFiles.map((f, i) => (
            <div key={i} className="relative group">
              {f.preview ? (
                <img src={f.preview} alt={f.filename} className="h-16 w-16 object-cover rounded border border-border" />
              ) : (
                <div className="h-16 w-16 flex items-center justify-center rounded border border-border bg-muted text-xs text-muted-foreground">{f.filename.split('.').pop()}</div>
              )}
              <button
                className="absolute -top-1 -right-1 bg-destructive text-destructive-foreground rounded-full w-4 h-4 text-xs flex items-center justify-center opacity-0 group-hover:opacity-100 focus-visible:opacity-100 max-md:opacity-100 transition-opacity"
                aria-label={`Remove ${f.filename}`}
                onClick={() => setPendingFiles(prev => prev.filter((_, j) => j !== i))}
              >×</button>
            </div>
          ))}
        </div>
      )}
      {voiceError && (
        <div
          role="alert"
          data-testid="voice-error-toast"
          className="flex items-center justify-between gap-2 rounded-t-2xl border-b border-red-500/30 bg-red-500/10 px-4 py-2 text-xs text-red-600 dark:text-red-400"
        >
          <span className="break-words min-w-0">{voiceError}</span>
          <button
            type="button"
            aria-label="Dismiss voice error"
            className="hover:opacity-70 shrink-0 px-1"
            onClick={() => setVoiceError(null)}
          >
            ×
          </button>
        </div>
      )}
      <textarea
        ref={ref}
        rows={1}
        placeholder={disabled ? "Session inactive" : streaming ? "Working... press ■ to stop" : "Send a message... (/ for commands)"}
        disabled={disabled}
        autoComplete="off"
        aria-label="Message"
        className="block w-full min-h-[44px] resize-none bg-transparent px-4 pt-3 pb-1 text-base outline-none placeholder:text-muted-foreground md:text-sm"
        onKeyDown={(e) => {
          if (showSuggestions) {
            if (e.key === "ArrowDown") { e.preventDefault(); setSelectedIdx(i => Math.min(i + 1, suggestions.length - 1)); return; }
            if (e.key === "ArrowUp") { e.preventDefault(); setSelectedIdx(i => Math.max(i - 1, 0)); return; }
            if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
              e.preventDefault();
              if (suggestions[selectedIdx]) selectSuggestion(suggestions[selectedIdx]);
              return;
            }
            if (e.key === "Escape") { setShowSuggestions(false); return; }
          }
          if (e.key === "ArrowUp" && !showSuggestions && ref.current?.selectionStart === 0) {
            e.preventDefault();
            if (historyIdx === -1) setSavedInput(ref.current?.value || "");
            const newIdx = Math.min(historyIdx + 1, history.length - 1);
            setHistoryIdx(newIdx);
            if (ref.current && history[newIdx]) ref.current.value = history[newIdx];
            return;
          }
          if (e.key === "ArrowDown" && !showSuggestions && ref.current?.selectionStart === (ref.current?.value.length || 0)) {
            e.preventDefault();
            if (historyIdx <= 0) {
              setHistoryIdx(-1);
              if (ref.current) ref.current.value = savedInput;
            } else {
              const newIdx = historyIdx - 1;
              setHistoryIdx(newIdx);
              if (ref.current && history[newIdx]) ref.current.value = history[newIdx];
            }
            return;
          }
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            handleSend();
          }
        }}
        onInput={() => { autoResize(); updateSuggestions(); }}
        onDrop={(e) => { e.preventDefault(); handleFiles(e.dataTransfer.files); }}
        onDragOver={(e) => e.preventDefault()}
        onBlur={() => setTimeout(() => setShowSuggestions(false), 200)}
      />
      <div className="flex min-w-0 items-center gap-1 px-2 pb-2">
        <Button size="sm" variant="ghost" onClick={() => fileInputRef.current?.click()} disabled={disabled} className="size-8 max-md:size-10 shrink-0 p-0" title="Attach file">
          <Paperclip className="h-4 w-4" />
        </Button>
        {voiceCapability.visible && (voiceState === "idle" || voiceState === "requesting") && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => void startVoiceRecording()}
            disabled={disabled || voiceState === "requesting"}
            className="size-8 max-md:size-10 shrink-0 p-0"
            data-testid="voice-mic-button"
            aria-label={voiceState === "requesting" ? "Requesting microphone access" : "Record voice note"}
            title={voiceState === "requesting" ? "Requesting microphone access..." : "Record voice note"}
          >
            {voiceState === "requesting" ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Mic className="h-4 w-4" />
            )}
          </Button>
        )}
        {voiceState === "recording" && (
          <div
            data-testid="voice-recording-controls"
            className="flex items-center gap-1.5 h-8 max-md:h-10 px-2 rounded-md border border-red-500/40 bg-red-500/10 shrink-0"
          >
            <span aria-hidden="true" className="h-2 w-2 rounded-full bg-red-500 animate-pulse shrink-0" />
            <span
              data-testid="voice-recording-timer"
              aria-live="polite"
              className="text-xs font-mono tabular-nums text-red-400 min-w-[2.5rem]"
            >
              {formatVoiceDuration(recordSec)}
            </span>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={cancelVoiceRecording}
              className="h-7 w-7 p-0 text-muted-foreground hover:text-foreground"
              data-testid="voice-cancel-button"
              aria-label="Cancel voice recording"
              title="Cancel recording"
            >
              <X className="h-3.5 w-3.5" />
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              onClick={stopAndTranscribe}
              className="h-7 w-7 p-0"
              data-testid="voice-stop-button"
              aria-label="Stop recording and transcribe"
              title="Stop and transcribe"
            >
              <Check className="h-3.5 w-3.5" />
            </Button>
          </div>
        )}
        {voiceState === "transcribing" && (
          <div
            data-testid="voice-transcribing-indicator"
            aria-live="polite"
            className="flex items-center gap-1.5 h-8 max-md:h-10 px-2.5 rounded-md border border-border bg-muted/40 text-xs text-muted-foreground shrink-0"
            title="Transcribing voice note..."
          >
            <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
            <span className="hidden sm:inline">Transcribing…</span>
          </div>
        )}
        <div className="ml-auto min-w-0 px-1">{controls}</div>
        {streaming ? (
          <Button size="sm" onClick={onAbort} title="Stop the running turn" aria-label="Stop" className="size-8 max-md:size-10 shrink-0 rounded-full bg-red-600 p-0 text-white hover:bg-red-700">
            <Square className="h-3.5 w-3.5 fill-current" />
          </Button>
        ) : (
          <Button size="sm" onClick={handleSend} disabled={disabled} title="Send" aria-label="Send" className="size-8 max-md:size-10 shrink-0 rounded-full bg-blue-600 p-0 text-white hover:bg-blue-700">
            <ArrowUp className="h-4 w-4" />
          </Button>
        )}
      </div>
    </div>
  );
}

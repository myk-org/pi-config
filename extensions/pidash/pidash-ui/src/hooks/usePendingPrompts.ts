import { useEffect, useMemo, useState } from "react";
import type { PendingUiRequestPayload, SessionInfo } from "@/types";
import { createLogger } from "@/lib/create-logger";

const log = createLogger("PendingPrompts");

/** Open questions of the waiting sessions, also of those this tab does not watch; `null` when they could not be loaded. */
export function usePendingPrompts(
  enabled: boolean,
  waiting: readonly SessionInfo[],
  send: (data: object) => void,
  onMessage: (handler: (data: any) => void) => () => void,
): ReadonlyMap<string, PendingUiRequestPayload[] | null> {
  const [prompts, setPrompts] = useState<ReadonlyMap<string, PendingUiRequestPayload[] | null>>(new Map());

  useEffect(() => onMessage((ev: any) => {
    if (ev?.type !== "pending-prompts") return;
    const requests = Array.isArray(ev.requests) ? ev.requests : null;
    log.debug("pending prompts received", { sessionId: ev.sessionId, count: requests?.length ?? null });
    setPrompts((prev) => new Map(prev).set(ev.sessionId, requests));
  }), [onMessage]);

  // A session can ask its next question right after an answer: its activity time tells them apart.
  const key = enabled ? waiting.map((s) => `${s.sessionId}\t${s.lastActivity}`).join("\n") : "";
  useEffect(() => {
    for (const line of key.split("\n").filter(Boolean)) send({ type: "pending-prompts", sessionId: line.split("\t")[0] });
  }, [key, send]);

  return useMemo(() => {
    const ids = new Set(waiting.map((s) => s.sessionId));
    return new Map([...prompts].filter(([id]) => ids.has(id)));
  }, [prompts, waiting]);
}

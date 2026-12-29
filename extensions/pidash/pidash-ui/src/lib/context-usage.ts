import type { SessionInfo, TokenUsage } from "@/types";

/** Share of the context window the last prompt filled, for the header meter and the message box. */
export function contextUsage(session: Pick<SessionInfo, "contextWindow">, tokens: TokenUsage | null) {
  const ctxWin = session.contextWindow || 1000000;
  const input = tokens?.input || 0;
  const cache = tokens?.cacheRead || 0;
  const cacheWrite = tokens?.cacheWrite || 0;
  // Prompt size = everything that entered the window this turn. `input` is the
  // FRESH tokens only (cache reads are reported separately), so in a cached
  // session it is a few dozen tokens and the gauge read 0% everywhere.
  const promptTokens = input + cache + cacheWrite;
  const pct = (promptTokens / ctxWin) * 100;
  return {
    ctxWin,
    promptTokens,
    pct,
    title: `Context window usage: ${promptTokens.toLocaleString()} / ${ctxWin.toLocaleString()} tokens (${input.toLocaleString()} fresh + ${cache.toLocaleString()} cache-read${cacheWrite ? ` + ${cacheWrite.toLocaleString()} cache-write` : ""})`,
  };
}

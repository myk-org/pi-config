/**
 * Wait for MCP servers to finish connecting before starting an automatic turn (#2089).
 *
 * Pi's `codemode` prompt section lists servers as "connecting" until their tools register. A
 * turn started meanwhile sends one version of the section and the next turn another, which
 * misses the prompt cache for the whole conversation.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "./logger.js";

const log = createLogger("mcp-settle");

export const MCP_SETTLE_MAX_MS = 10_000;

/** Resolve once no tool namespace is pending, or after `maxMs`. Never rejects. */
export async function waitForMcpSettled(
  pi: Pick<ExtensionAPI, "getPendingNamespaces">,
  maxMs: number = MCP_SETTLE_MAX_MS,
): Promise<void> {
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), maxMs);
    timer.unref?.();
  });
  try {
    for (;;) {
      const pending = pi.getPendingNamespaces();
      if (pending.length === 0) break;
      // A server that fails to connect rejects `ready`; that also settles its prompt entry.
      const settled = Promise.allSettled(pending.map((entry) => entry.ready)).then(async () => {
        // Let Pi drop the settled namespaces before looking again.
        await new Promise((resolve) => setImmediate(resolve));
        return "settled" as const;
      });
      if ((await Promise.race([settled, deadline])) === "timeout") {
        log.info("mcp_settle_timeout", { maxMs, pending: pending.length });
        return;
      }
    }
    log.debug("mcp_settled", { elapsedMs: Date.now() - started });
  } catch (err) {
    // Advisory wait: a stale runtime must not stop the caller.
    log.debug("mcp_settle_failed", { error: String(err) });
  } finally {
    clearTimeout(timer);
  }
}

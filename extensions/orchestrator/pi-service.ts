/** `/pi-service on|off|status`: keep the hub, PiDash and the Status Page running without an open Pi. */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { DaemonActionExecutor } from "../shared/daemon-manager.js";
import { isLoopbackBindAddress } from "../shared/lan-host.js";
import { hasInteractiveTui, isHeadlessChildSession } from "../shared/live-ctx.js";
import { createLogger } from "../shared/logger.js";
import {
  installServices,
  isServiceInstalled,
  isServiceSupported,
  removeServices,
  SERVICES,
  serviceState,
  serviceTarget,
  startThroughService,
  variablesTheServiceLacks,
} from "../shared/user-service.js";
import { isRemoteHubMode, isRemoteMachinesEnabled } from "./project-settings.js";

const log = createLogger("user-service");

const installed = (): boolean => SERVICES.some(({ name }) => isServiceInstalled(name));

function statusText(): string {
  if (!installed()) return "The service is off: the hub, PiDash and the Status Page start with Pi. Turn it on with /pi-service on.";
  const lines = SERVICES.map(({ name, title, daemon }) => {
    const state = serviceState(name);
    const reason = serviceTarget(name).enabled ? ` (start it with /${daemon} start)` : " (turned off in the settings)";
    return `${title}: ${state}${state === "running" ? "" : reason}`;
  });
  const missing = variablesTheServiceLacks();
  if (missing.length > 0) {
    lines.push(`Set in this shell, but not for the service: ${missing.join(", ")}. If the servers need them, use /pi-config-settings${process.platform === "linux" ? " or a file in ~/.config/environment.d" : ""}.`);
  }
  return `The service is on.\n${lines.join("\n")}`;
}

export function registerPiService(pi: ExtensionAPI, executorOf: (name: string) => DaemonActionExecutor | undefined): void {
  if (isHeadlessChildSession()) return;

  /** Puts every enabled server under its new owner. Without a TUI (the installer) there is none to replace. */
  async function restartServers(ctx: any): Promise<string[]> {
    const failed: string[] = [];
    for (const { name, daemon, title } of SERVICES) {
      const target = serviceTarget(name);
      if (!target.enabled) continue;
      const execute = hasInteractiveTui(ctx) ? executorOf(daemon) : undefined;
      if (execute) {
        const result = await execute("restart", ctx, { notifyProgress: false });
        if (!result.ok && !result.disabled) failed.push(title);
      } else if (installed() && !startThroughService(name, target)) failed.push(title);
    }
    return failed;
  }

  pi.registerCommand("pi-service", {
    description: "Keep the hub, PiDash and the Status Page running without an open Pi — /pi-service on|off|status",
    getArgumentCompletions: (prefix) =>
      [
        { value: "on", label: "on", description: "Start the servers with this machine" },
        { value: "off", label: "off", description: "Start the servers with Pi again" },
        { value: "status", label: "status", description: "Show what the service runs" },
      ].filter((item) => item.value.startsWith(prefix.toLowerCase())),
    handler: async (args, ctx) => {
      const say = (text: string, level: "info" | "error" = "info"): void => {
        if (ctx.hasUI) ctx.ui.notify(text, level);
        else process.stdout.write(`${text}\n`);
      };
      const action = args.trim().toLowerCase() || "status";
      try {
        if (action === "status") return say(statusText());
        if (action !== "on" && action !== "off") return say("Usage: /pi-service on|off|status", "error");
        if (action === "off" && !installed()) return say(statusText());
        if (action === "on" && isRemoteHubMode(ctx.cwd)) {
          return say("This machine uses the hub of another machine (pi_ws_remote_url). Turn the service on there.", "error");
        }
        if (ctx.hasUI) say(action === "on" ? "Moving the servers to the service…" : "Removing the service…");
        const stopOld = action === "off" ? removeServices() : undefined;
        const notes = stopOld ? ["The servers start with Pi again."] : installServices();
        const failed = await restartServers(ctx);
        stopOld?.();
        log.info("service_changed", { action, failed });
        if (failed.length > 0) notes.push(`Did not start: ${failed.join(", ")}. See /pi-service status and the logs in ~/.pi.`);
        say(`${notes.join("\n")}${action === "on" ? `\n${statusText()}` : ""}`, failed.length > 0 ? "error" : "info");
      } catch (error) {
        log.error("service_change_failed", { action, error: String(error) });
        say(`/pi-service ${action} failed: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
    },
  });

  // Told once: other machines can only connect while a hub runs here.
  pi.on("session_start", (_event, ctx) => {
    if (process.env.NODE_TEST_CONTEXT !== undefined || !hasInteractiveTui(ctx)) return;
    if (installed() || !isServiceSupported() || isRemoteHubMode(ctx.cwd) || !isRemoteMachinesEnabled(ctx.cwd)) return;
    if (isLoopbackBindAddress(serviceTarget("hub").bind)) return;
    const marker = path.join(os.homedir(), ".pi", "run", "service-hint-shown");
    if (fs.existsSync(marker)) return;
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, "");
    // Not "info": Pi replaces that line with the next status message.
    ctx.ui.notify("Other machines reach this hub only while Pi runs here. /pi-service on keeps it running, also after a restart of this machine.", "warning");
  });
}

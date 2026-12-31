/** `/pi-service on|off|env|status`: keep the hub, with PiDash, PiDiff and the Status Page, running without an open Pi. */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { DaemonActionExecutor } from "../shared/daemon-manager.js";
import { isLoopbackBindAddress } from "../shared/lan-host.js";
import { hasInteractiveTui, isHeadlessChildSession, isLiveExtensionCtx } from "../shared/live-ctx.js";
import { createLogger } from "../shared/logger.js";
import {
  hasOldServices,
  installService,
  isServiceInstalled,
  isServiceSupported,
  removeOldServices,
  removeServiceEnv,
  removeService,
  saveServiceEnv,
  serviceEnvPath,
  serviceState,
  serviceTarget,
  startThroughService,
  stopThroughService,
  variablesTheServiceLacks,
} from "../shared/user-service.js";
import { isRemoteHubMode, isRemoteMachinesEnabled } from "./project-settings.js";

const log = createLogger("user-service");
const SETTLE_MS = 3_000;
const HINT_DELAY_MS = 6_000;

const installed = (): boolean => isServiceInstalled() || hasOldServices();

async function statusText(): Promise<string> {
  const state = await serviceState();
  if (!state && hasOldServices()) return "The services of an older pi-config are on. /pi-service on replaces them with the one of the hub.";
  if (!state) return "The service is off: the hub starts with Pi, and PiDash, PiDiff and the Status Page start with the hub. Turn it on with /pi-service on.";
  const reason = state === "running" ? "" : serviceTarget().enabled ? " (/pi-service on starts it)" : " (this machine uses the hub of another machine, pi_ws_remote_url)";
  const missing = variablesTheServiceLacks();
  return [
    `The service is on. The hub is ${state}${reason}.${state === "running" ? " /pidash status, /pidiff status and /statuspage status show its servers." : ""}`,
    ...(hasOldServices() ? ["The services of an older pi-config are still installed. /pi-service on removes them."] : []),
    ...(missing.length > 0 ? [`Set in this shell, but missing or different for the service: ${missing.join(", ")}. /pi-service env gives them to the service.`] : []),
  ].join("\n");
}

export function registerPiService(pi: ExtensionAPI, executorOf: (name: string) => DaemonActionExecutor | undefined): void {
  if (isHeadlessChildSession()) return;

  /** Stores what this shell has and the service lacks. */
  function giveVariables(names: string[]): string {
    const refused = saveServiceEnv(Object.fromEntries(names.map((name) => [name, process.env[name]!])));
    log.info("service_env_saved", { names, refused });
    const saved = names.filter((name) => !refused.includes(name));
    return [
      saved.length > 0 ? `Saved for the service: ${saved.join(", ")} (${serviceEnvPath()}, readable only by you).` : "",
      refused.length > 0 ? `Not saved, because the value has every kind of quote: ${refused.join(", ")}.` : "",
    ].filter(Boolean).join("\n");
  }

  /**
   * Puts the hub under its new owner. A hub that runs at the service's address is replaced by the session that knows
   * it; one at another address belongs to a project and stays. False when the service could not take it over.
   */
  async function handOver(ctx: any, on: boolean): Promise<boolean> {
    const target = serviceTarget();
    if (!target.enabled) return true;
    const execute = hasInteractiveTui(ctx) ? executorOf("pi-ws") : undefined;
    const now = await execute?.("status", ctx);
    if (execute && now?.running && !now.disabled && !now.remote && now.port === target.port) {
      await execute("restart", ctx, { notifyProgress: false });
    } else if (on) startThroughService(target);
    if (!on) return true;
    // A hub that finds its port taken ends again within a moment.
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    return (await serviceState()) === "running";
  }

  pi.registerCommand("pi-service", {
    description: "Keep the hub, PiDash, PiDiff and the Status Page running without an open Pi — /pi-service on|off|env|status",
    getArgumentCompletions: (prefix) =>
      [
        { value: "on", label: "on", description: "Start the hub and its servers with this machine" },
        { value: "off", label: "off", description: "Start the hub and its servers with Pi again" },
        { value: "env", label: "env", description: "Give the service the variables of this shell, such as GITHUB_TOKEN" },
        { value: "status", label: "status", description: "Show what the service runs" },
      ].filter((item) => item.value.startsWith(prefix.toLowerCase())),
    handler: async (args, ctx) => {
      const say = (text: string, level: "info" | "error" = "info"): void => {
        if (ctx.hasUI) ctx.ui.notify(text, level);
        else process.stdout.write(`${text}\n`);
      };
      const action = args.trim().toLowerCase() || "status";
      try {
        if (action === "status") return say(await statusText());
        if (action !== "on" && action !== "off" && action !== "env") return say("Usage: /pi-service on|off|env|status", "error");
        // Also without a service: the file has tokens in plain text.
        if (action === "off" && !installed()) removeServiceEnv();
        if (action !== "on" && !installed()) return say(await statusText());
        if (action === "on" && !serviceTarget().enabled) {
          return say("This machine uses the hub of another machine (pi_ws_remote_url). Turn the service on there.", "error");
        }
        const missing = action === "off" ? [] : variablesTheServiceLacks();
        if (action === "env" && missing.length === 0) return say("The service already has the variables of this shell.");
        const give = action === "env" || (missing.length > 0 && ctx.hasUI && (await ctx.ui.confirm(
          "Give the service these variables of your shell?",
          `${missing.join(", ")}\n\nWithout them the servers may not reach GitHub or Discord. They are stored in ${serviceEnvPath()}, readable only by you, until /pi-service off.`,
        )));
        const saved = give ? giveVariables(missing) : "";
        if (ctx.hasUI) say(action === "env" ? "Restarting the hub…" : action === "on" ? "Moving the hub to the service…" : "Removing the service…");
        const stopOld = action === "off" ? removeService() : undefined;
        const notes = stopOld ? ["The hub starts with Pi again."] : action === "on" ? installService() : [];
        if (saved) notes.unshift(saved);
        // A hub that already runs would keep its old variables.
        if (action === "env") stopThroughService();
        const taken = await handOver(ctx, action !== "off");
        stopOld?.();
        if (action === "on" && taken) removeOldServices();
        if (action === "off") removeServiceEnv();
        log.info("service_changed", { action, taken });
        if (!taken) notes.push(`The service could not take over the hub. ${ctx.hasUI ? "Another open Pi with an older version may have started one first: run /reload there, then /pi-service on again" : "If Pi started it before, use /pi-service on inside Pi"}. The log is ~/.pi/logs/pi-ws-server/daemon.log.`);
        say(`${notes.join("\n")}${action === "off" ? "" : `\n${await statusText()}`}`, taken ? "info" : "error");
      } catch (error) {
        log.error("service_change_failed", { action, error: String(error) });
        say(`/pi-service ${action} failed: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
    },
  });

  // Told once: other machines can only connect while a hub runs here.
  let hintTimer: NodeJS.Timeout | undefined;
  pi.on("session_start", (_event, ctx) => {
    clearTimeout(hintTimer);
    if (process.env.NODE_TEST_CONTEXT !== undefined || !hasInteractiveTui(ctx)) return;
    if (installed() || !isServiceSupported() || isRemoteHubMode(ctx.cwd) || !isRemoteMachinesEnabled(ctx.cwd)) return;
    if (isLoopbackBindAddress(serviceTarget().bind)) return;
    const marker = path.join(os.homedir(), ".pi", "run", "service-hint-shown");
    if (fs.existsSync(marker)) return;
    // Pi clears earlier messages while it starts.
    hintTimer = setTimeout(() => {
      if (!isLiveExtensionCtx(ctx)) return;
      fs.mkdirSync(path.dirname(marker), { recursive: true });
      fs.writeFileSync(marker, "");
      // Not "info": Pi replaces that line with the next status message.
      ctx.ui.notify("Other machines reach this hub only while Pi runs here. /pi-service on keeps it running, also after a restart of this machine.", "warning");
    }, HINT_DELAY_MS);
    hintTimer.unref();
  });
  pi.on("session_shutdown", () => clearTimeout(hintTimer));
}

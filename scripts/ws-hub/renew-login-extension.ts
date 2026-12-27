/**
 * For `login-renewal.ts`: `pi auth` does not know providers that an extension adds. A Pi with its
 * extensions does, and renews a login in its last five minutes when somebody asks for it. No model is called.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
  pi.on("session_start", async (_event, ctx) => {
    await ctx.modelRegistry.getApiKeyForProvider(process.env.PI_RENEW_LOGIN ?? "");
    process.exit(0);
  });
}

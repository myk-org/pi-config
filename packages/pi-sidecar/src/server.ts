#!/usr/bin/env node
// Clear process.argv[1] so the subagent extension's getPiInvocation() falls
// through to `{ command: "pi", args }` instead of re-running the sidecar.
// This is intentionally in the CLI entry point (not startSidecar()) to avoid
// clobbering argv[1] for programmatic consumers.
// TODO(#47): Remove when upstream getPiInvocation() supports override.
process.argv[1] = "";

import { bindSidecarListenExit, startSidecar } from "./index.js";
const handle = startSidecar();
bindSidecarListenExit(handle);

// Without this, a container (where the sidecar is PID 1) ignores the stop signal until it is killed.
// A second signal ends the process at once.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => void handle.close().finally(() => process.exit(0)));
}

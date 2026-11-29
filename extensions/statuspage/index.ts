/**
 * Status Page Extension for pi
 *
 * Manages the built-in loopback PR & work Status Page daemon (`scripts/statuspage/statuspage_server.py`),
 * exposes `/statuspage` + `daemon_manage(name="statuspage")`, shows a clickable TUI status bar link,
 * and publishes daemon port/slug state to PiDash.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { assertMinPiVersionOnLoad } from "../shared/pi-version.js";
import { registerStatuspage } from "./statuspage.js";

export default function (pi: ExtensionAPI) {
  assertMinPiVersionOnLoad("statuspage");
  registerStatuspage(pi);
}

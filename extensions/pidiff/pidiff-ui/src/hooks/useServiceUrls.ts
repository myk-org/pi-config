import { useEffect, useState } from "react";
import type { ServiceUrls } from "@ui/web-ui.js";
import { createLogger } from "../lib/create-logger";

const log = createLogger("useServiceUrls");

/** Where PiDash and the Status Page are: on the machine of this page. One that does not run has no address. */
export function useServiceUrls(connected: boolean): ServiceUrls {
  const [urls, setUrls] = useState<ServiceUrls>({});
  useEffect(() => {
    let live = true;
    const ask = async () => {
      try {
        const res = await fetch("/api/pages", { cache: "no-store" });
        if (!res.ok) return;
        const { pidash, statuspage } = await res.json();
        const urlOf = (port: unknown) => (typeof port === "number" && port > 0 ? `http://${window.location.hostname}:${port}` : null);
        if (live) setUrls({ pidash: urlOf(pidash), statuspage: urlOf(statuspage) });
      } catch (err) {
        log.warn("failed to ask for the other pages", { err: String(err) });
      }
    };
    void ask();
    window.addEventListener("focus", ask);
    return () => {
      live = false;
      window.removeEventListener("focus", ask);
    };
  }, [connected]);
  return urls;
}

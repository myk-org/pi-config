import { useEffect, useRef } from "react";
import { renderServiceNav, type ServiceId, type ServiceUrls } from "./web-ui.js";

interface Props {
  current: ServiceId;
  urls: ServiceUrls;
  session?: string | null;
  worktree?: string | null;
}

/** The links between PiDash, PiDiff and the Status Page. */
export function ServiceNav({ current, urls, session, worktree }: Props) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (ref.current) renderServiceNav(ref.current, current, urls, { session, worktree });
  }, [current, urls, session, worktree]);
  return <nav ref={ref} />;
}

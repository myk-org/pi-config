import { useCallback, useRef, useState } from "react";
import { attachSidebarResize, loadSidebarWidth } from "./sidebar-resize.js";

/** `handleRef` goes on the empty element that is the resize bar. `fallback` is the width before one was saved. */
export function useSidebarWidth(fallback?: number): { width: number; handleRef: (handle: HTMLElement | null) => void } {
  const [width, setWidth] = useState(() => loadSidebarWidth(fallback));
  const detach = useRef<(() => void) | null>(null);
  const handleRef = useCallback((handle: HTMLElement | null) => {
    detach.current?.();
    detach.current = handle ? attachSidebarResize(handle, setWidth, fallback) : null;
  }, [fallback]);
  return { width, handleRef };
}

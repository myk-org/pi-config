export const SIDEBAR_WIDTH: { min: number; max: number; initial: number; step: number };
export function loadSidebarWidth(fallback?: number): number;
export function attachSidebarResize(handle: HTMLElement, onWidth: (width: number) => void, fallback?: number): () => void;

export type Theme = "dark" | "light";
export type ServiceId = "pidash" | "pidiff" | "statuspage";
export type ServiceUrls = Partial<Record<ServiceId, string | null>>;
export interface ServicePlace {
  session?: string | null;
  worktree?: string | null;
}
export function loadChoice(name: string): string | null;
export function saveChoice(name: string, value: string): void;
export function loadTheme(): Theme;
export function applyTheme(theme: Theme): void;
export function setTheme(theme: Theme): void;
export function followTheme(onTheme: (theme: Theme) => void): () => void;
export function goToPlace(before: string | null, next: string): void;
export function renderServiceNav(nav: HTMLElement, current: ServiceId, urls: ServiceUrls, place?: ServicePlace): void;
export const SIDEBAR_WIDTH: { min: number; max: number; initial: number; step: number };
export function loadSidebarWidth(fallback?: number): number;
export function attachSidebarResize(handle: HTMLElement, onWidth: (width: number) => void, fallback?: number): () => void;

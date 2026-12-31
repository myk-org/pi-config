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
export function askFirst(question: string, action: string): Promise<boolean>;
export function loadKeys(): Record<string, string> | null;
export function saveKeys(keys: Record<string, string>): void;
export function matchesKeybinding(event: KeyboardEvent, binding: string): boolean;
export interface PlacePage {
  word: string;
  places: () => { id: string; label: string; detail?: string }[];
  current: () => string | null | undefined;
  open: (id: string) => void;
}
export function attachPlaceKeys(page: PlacePage): { find: () => void; help: () => void; detach: () => void };
export interface UsageProject {
  project_key: string;
  project_name: string;
  sessions: { session_id: string; session_name: string; is_peer?: boolean; parent_session_id?: string; machine?: string | null; remote?: boolean }[];
}
export function usageProjectLabel(project: UsageProject, projects: UsageProject[]): { name: string; place: string };

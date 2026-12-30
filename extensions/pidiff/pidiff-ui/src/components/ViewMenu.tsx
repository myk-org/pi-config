import type { ReactNode } from "react";
import { SlidersHorizontal } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/popover";
import { cn } from "@/lib/utils";
import { Switch } from "./ui/switch";

export const TOOL_BUTTON =
  "inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 text-[13px] font-medium transition-colors hover:bg-secondary disabled:cursor-default disabled:opacity-50";

/** Buttons of which one is on. */
export function Segments<T extends string>({ value, options, onChange, label, className }: {
  value: T;
  options: ReadonlyArray<readonly [T, string]>;
  onChange: (value: T) => void;
  label: string;
  className?: string;
}) {
  return (
    <div role="group" aria-label={label} className={cn("flex shrink-0 rounded-lg bg-secondary p-0.5", className)}>
      {options.map(([option, text]) => (
        <button
          key={option}
          type="button"
          aria-pressed={value === option}
          onClick={() => onChange(option)}
          className={cn(
            "cursor-pointer rounded-md px-2.5 py-1 text-[13px] font-medium",
            value === option
              ? "bg-background text-foreground shadow-sm dark:bg-[#44474e]"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex min-h-9 items-center justify-between gap-3">
      <span>{label}</span>
      {children}
    </label>
  );
}

function Choice<T extends string | number>({ label, value, options, onChange, children }: {
  label: string;
  value: T;
  options: ReadonlyArray<readonly [T, string]>;
  onChange: (value: T) => void;
  children?: ReactNode;
}) {
  return (
    <Row label={label}>
      <select
        value={value}
        onChange={(e) => onChange((typeof value === "number" ? Number(e.target.value) : e.target.value) as T)}
        className="h-8 w-[170px] rounded-lg border border-border bg-background px-2 text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {options.map(([option, text]) => <option key={option} value={option}>{text}</option>)}
        {children}
      </select>
    </Row>
  );
}

export type DiffStyle = "unified" | "split";

export interface ViewOptions {
  diffStyle: DiffStyle;
  diffIndicators: "bars" | "classic" | "none";
  lineDiffType: "word-alt" | "word" | "char" | "none";
  disableBackground: boolean;
  overflow: "scroll" | "wrap";
  disableLineNumbers: boolean;
  hunkSeparators: "line-info" | "line-info-basic" | "metadata" | "simple";
  fontSize: number;
  /** `auto` follows the light or dark page. */
  theme: string;
}

export const DEFAULT_VIEW: ViewOptions = {
  diffStyle: "split",
  diffIndicators: "bars",
  lineDiffType: "word-alt",
  disableBackground: false,
  overflow: "scroll",
  disableLineNumbers: false,
  hunkSeparators: "line-info",
  fontSize: 13,
  theme: "auto",
};

const THEME_GROUPS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["Pierre", ["pierre-dark", "pierre-light"]],
  ["GitHub", ["github-dark", "github-dark-default", "github-dark-dimmed", "github-light", "github-light-default"]],
  ["Popular", [
    "dracula", "dracula-soft", "monokai", "nord", "one-dark-pro", "tokyo-night", "night-owl", "vitesse-dark", "vitesse-light", "poimandres", "rose-pine", "rose-pine-moon", "catppuccin-mocha", "catppuccin-frappe", "solarized-dark", "solarized-light", "min-dark", "min-light", "synthwave-84", "houston", "vesper",
  ]],
  ["Material", [
    "material-theme", "material-theme-darker", "material-theme-ocean", "material-theme-palenight",
  ]],
];

export function ViewMenu({ view, onChange }: { view: ViewOptions; onChange: (change: Partial<ViewOptions>) => void }) {
  return (
    <Popover>
      <PopoverTrigger title="View options" className={TOOL_BUTTON}>
        <SlidersHorizontal className="size-3.5" />View
      </PopoverTrigger>
      <PopoverContent side="bottom" className="w-[320px] max-w-[calc(100vw-8px)] rounded-xl px-3.5 py-2.5 text-[13px]">
        <Choice label="Code theme" value={view.theme} options={[["auto", "Same as the page"]]} onChange={(theme) => onChange({ theme })}>
          {THEME_GROUPS.map(([group, names]) => (
            <optgroup key={group} label={group}>
              {names.map((name) => <option key={name} value={name}>{name}</option>)}
            </optgroup>
          ))}
        </Choice>
        <Choice label="Font size" value={view.fontSize} options={[11, 12, 13, 14, 15, 16].map((n) => [n, `${n}px`] as const)}
          onChange={(fontSize) => onChange({ fontSize })} />
        <Choice label="Changed words" value={view.lineDiffType}
          options={[["word-alt", "word-alt"], ["word", "word"], ["char", "char"], ["none", "none"]]}
          onChange={(lineDiffType) => onChange({ lineDiffType })} />
        <Choice label="Hidden lines" value={view.hunkSeparators}
          options={[["line-info", "line-info"], ["line-info-basic", "line-info-basic"], ["metadata", "metadata"], ["simple", "simple"]]}
          onChange={(hunkSeparators) => onChange({ hunkSeparators })} />
        <Choice label="Change marks" value={view.diffIndicators} options={[["bars", "Bars"], ["classic", "Classic"], ["none", "None"]]}
          onChange={(diffIndicators) => onChange({ diffIndicators })} />
        <div className="md:hidden">
          <Row label="Side by side">
            <Switch checked={view.diffStyle === "split"} onCheckedChange={(on) => onChange({ diffStyle: on ? "split" : "unified" })} />
          </Row>
        </div>
        <Row label="Backgrounds">
          <Switch checked={!view.disableBackground} onCheckedChange={(on) => onChange({ disableBackground: !on })} />
        </Row>
        <Row label="Wrap long lines">
          <Switch checked={view.overflow === "wrap"} onCheckedChange={(on) => onChange({ overflow: on ? "wrap" : "scroll" })} />
        </Row>
        <Row label="Line numbers">
          <Switch checked={!view.disableLineNumbers} onCheckedChange={(on) => onChange({ disableLineNumbers: !on })} />
        </Row>
      </PopoverContent>
    </Popover>
  );
}

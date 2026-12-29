const COLORS = ["#22b8a7", "#a78bfa", "#f59e5b", "#4c8dff", "#ec6a9c", "#84b84c", "#d9a53a", "#5ab4e0"];

export function projectName(cwd: string | undefined): string {
  return (cwd || "").split("/").filter(Boolean).pop() || cwd || "session";
}

/** Two letters in a colour that stays the same for a project, to find its sessions at a glance. */
export function ProjectTile({ cwd }: { cwd: string | undefined }) {
  const name = projectName(cwd);
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const letters = (words.length > 1 ? words[0][0] + words[1][0] : name.slice(0, 2)).toUpperCase();
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  const color = COLORS[hash % COLORS.length];
  return (
    <span
      aria-hidden="true"
      className="grid size-[18px] shrink-0 select-none place-items-center rounded-[5px] text-[9px] font-bold leading-none"
      style={{
        background: `color-mix(in srgb, ${color} 24%, transparent)`,
        color: `color-mix(in srgb, ${color} 70%, var(--foreground))`,
      }}
    >
      {letters}
    </span>
  );
}

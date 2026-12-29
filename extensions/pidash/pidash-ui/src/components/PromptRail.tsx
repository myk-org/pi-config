import { useEffect, useState, type KeyboardEvent, type RefObject } from "react";
import { cn } from "@/lib/utils";

export interface RailPrompt {
  id: string;
  title: string;
  /** Start of the answer. */
  reply: string;
}

interface Props {
  prompts: RailPrompt[];
  viewportRef: RefObject<HTMLDivElement | null>;
  onJump: (id: string) => void;
}

/** One line per prompt of the user at the edge of the chat: hover shows the prompt, a click jumps to it. */
export function PromptRail({ prompts, viewportRef, onJump }: Props) {
  const [inView, setInView] = useState<ReadonlySet<string>>(new Set());
  const [preview, setPreview] = useState<{ id: string; top: number } | null>(null);
  const lastId = prompts[prompts.length - 1]?.id;
  const ids = prompts.map((p) => p.id).join();

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    let frame: number | null = null;
    // A prompt is in view while any part of its turn is: from its own top to the next prompt.
    const measure = () => {
      frame = null;
      const { top, bottom } = viewport.getBoundingClientRect();
      const rows = [...viewport.querySelectorAll<HTMLElement>("[data-prompt-id]")]
        .map((el) => ({ id: el.dataset.promptId!, top: el.getBoundingClientRect().top }));
      const next = rows.filter((row, i) => row.top < bottom && (rows[i + 1]?.top ?? Infinity) > top + 1).map((row) => row.id);
      setInView((prev) => (prev.size === next.length && next.every((id) => prev.has(id)) ? prev : new Set(next)));
    };
    const schedule = () => { frame ??= requestAnimationFrame(measure); };
    schedule();
    viewport.addEventListener("scroll", schedule);
    return () => {
      viewport.removeEventListener("scroll", schedule);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [viewportRef, ids]);

  if (prompts.length < 2) return null;

  const show = (id: string, el: HTMLElement) => {
    const box = el.closest("nav")?.getBoundingClientRect();
    const row = el.getBoundingClientRect();
    if (box) setPreview({ id, top: row.top + row.height / 2 - box.top });
  };
  const moveFocus = (e: KeyboardEvent<HTMLButtonElement>) => {
    const target = e.key === "ArrowUp" ? e.currentTarget.previousElementSibling
      : e.key === "ArrowDown" ? e.currentTarget.nextElementSibling : null;
    if (!target) return;
    e.preventDefault();
    (target as HTMLElement).focus();
  };
  // Tab reaches the rail once; the arrow keys move inside it.
  const tabStop = prompts.find((p) => inView.has(p.id))?.id ?? lastId;
  const shown = preview && prompts.find((p) => p.id === preview.id);

  return (
    <nav
      aria-label="Your prompts"
      data-testid="prompt-rail"
      className="pointer-events-none absolute inset-y-6 left-0 z-10 flex w-7 flex-col justify-center max-md:hidden"
      onMouseLeave={() => setPreview(null)}
    >
      <div className="scrollbar-none pointer-events-auto flex max-h-full flex-col overflow-y-auto" onScroll={() => setPreview(null)}>
        {prompts.map((p) => (
          <button
            key={p.id}
            type="button"
            aria-label={`Jump to prompt: ${p.title}`}
            aria-current={inView.has(p.id) ? "true" : undefined}
            tabIndex={p.id === tabStop ? 0 : -1}
            className="group flex h-2.5 shrink-0 cursor-pointer items-center pl-2 outline-none"
            onClick={() => onJump(p.id)}
            onMouseEnter={(e) => show(p.id, e.currentTarget)}
            onFocus={(e) => show(p.id, e.currentTarget)}
            onBlur={() => setPreview(null)}
            onKeyDown={moveFocus}
          >
            <span
              className={cn(
                "h-0.5 w-2 rounded-full bg-muted-foreground/40 transition-all group-hover:w-4 group-hover:bg-foreground group-focus-visible:w-4 group-focus-visible:bg-foreground",
                inView.has(p.id) && "w-3 bg-foreground",
              )}
            />
          </button>
        ))}
      </div>
      {shown && (
        <div
          aria-hidden="true"
          className="absolute left-8 w-80 -translate-y-1/2 rounded-xl border border-border bg-popover p-3 text-sm shadow-xl"
          style={{ top: preview!.top }}
        >
          <div className="truncate font-semibold">{shown.title}</div>
          {shown.reply && <div className="mt-1 line-clamp-3 break-words text-muted-foreground">{shown.reply}</div>}
        </div>
      )}
    </nav>
  );
}

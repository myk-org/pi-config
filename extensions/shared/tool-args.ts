/**
 * Accept the other names and values that agents often send for a tool argument.
 *
 * Pi runs a tool's `prepareArguments` before it checks the arguments, so the call runs instead of
 * being rejected and repeated. Only a missing argument is filled in; what stays unclear is left
 * for Pi's own error.
 */

type Args = Record<string, unknown>;

export interface TolerantArgs {
  /** Argument name -> other names that mean the same. */
  aliases?: Record<string, readonly string[]>;
  /** Argument name -> change for a value that was sent. Return the value itself to leave it alone. */
  values?: Record<string, (value: unknown) => unknown>;
}

export function tolerantArgs({ aliases = {}, values = {} }: TolerantArgs): (args: unknown) => any {
  return (raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
    const args: Args = { ...(raw as Args) };
    for (const [name, others] of Object.entries(aliases)) {
      if (args[name] !== undefined) continue;
      const sent = others.filter((other) => args[other] !== undefined);
      // Two candidates may differ, so do not choose one.
      if (sent.length !== 1) continue;
      args[name] = args[sent[0]!];
      delete args[sent[0]!];
    }
    for (const [name, change] of Object.entries(values)) {
      if (args[name] !== undefined) args[name] = change(args[name]);
    }
    return args;
  };
}

/** Keep a number inside the range that the tool accepts. */
export function clampTo(min: number, max: number): (value: unknown) => unknown {
  return (value) => (typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : value);
}

/** Replace known words; anything else is left alone. */
export function wordsTo(words: Record<string, unknown>): (value: unknown) => unknown {
  return (value) => {
    const word = typeof value === "string" ? value.trim().toLowerCase() : "";
    return Object.hasOwn(words, word) ? words[word] : value;
  };
}

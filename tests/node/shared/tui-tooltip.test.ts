import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderTooltipBox } from "../../../extensions/shared/tui-tooltip.js";

describe("tui-tooltip core primitive", () => {
  it("preserves ANSI SGR color sequences while stripping unsafe control sequences", () => {
    const rendered = renderTooltipBox(
      {
        title: "\x1b[38;5;39mColored Title\x1b[39m\x1b]0;evil\x07",
        lines: ["\x1b[32m● active\x1b[39m \x1b[2Jclean\x07"],
      },
      { maxWidth: 48, maxLines: 4 },
    );
    const joined = rendered.lines.join("\n");
    assert.ok(joined.includes("\x1b[32m"), "expected SGR foreground escape to be preserved");
    assert.ok(joined.includes("\x1b[39m"), "expected SGR reset escape to be preserved");
    assert.ok(!joined.includes("[32m") || joined.includes("\x1b[32m"), "must not leave bare [32m text");
    assert.ok(!joined.includes("evil"), "OSC title sequence must be stripped");
    assert.ok(!joined.includes("\x1b[2J"), "non-SGR CSI clear sequence must be stripped");
    assert.ok(!joined.includes("\x07"), "BEL control char must be stripped");
  });
});

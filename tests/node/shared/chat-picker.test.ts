/**
 * Picker ordering/paging — the rule behind `/model` opening on the provider you
 * already use instead of at `google` because it sorts first.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildPickerPage,
  pickerPageCount,
  PICKER_PAGE_SIZE,
  type PickerEntry,
} from "../../../extensions/shared/chat/chat-picker.ts";

describe("picker offsets", () => {
  const many: PickerEntry[] = Array.from({ length: 60 }, (_, i) => ({
    id: `m${i}`, label: `model-${i}`, group: i < 30 ? "aaa" : "zzz",
  }));

  it("keeps paging stable and complete under a preferred group", () => {
    // Qodo 691703dd: rebuilding page 2 without the preference reordered the
    // list, so models were skipped or duplicated across the boundary.
    const seen: string[] = [];
    const pages = pickerPageCount(many.length);
    for (let page = 1; page <= pages; page++) {
      const built = buildPickerPage(many, page, { preferGroup: "zzz" });
      assert.equal(built.offset, (page - 1) * PICKER_PAGE_SIZE);
      seen.push(...built.items.map((entry) => entry.id));
    }
    assert.equal(seen.length, many.length);
    assert.equal(new Set(seen).size, many.length, "every model appears exactly once");
    assert.equal(seen[0], "m30", "the preferred group still leads the first page");
  });
});

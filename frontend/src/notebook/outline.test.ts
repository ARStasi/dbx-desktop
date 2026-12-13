import { test } from "node:test";
import assert from "node:assert/strict";
import { outline } from "./outline.ts";
import { newCell } from "./format.ts";

test("outline headings, symbols and languages require no execution", () => {
  assert.deepEqual(outline(newCell("%md # Title\n~~~\n# comment\n~~~\n## Notes")).symbols, ["Title", "Notes"]);
  assert.deepEqual(outline(newCell("class Table:\n    pass\nasync def load():\n    pass\nanswer = 1")).symbols, [
    "Table",
    "load",
    "answer",
  ]);
  assert.equal(outline(newCell("%sql create temp view prices as select 1")).title, "prices");
});

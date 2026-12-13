import test from "node:test";
import assert from "node:assert/strict";
import { blankBook, section, queryGroups, queryKey, definition, change } from "./model.ts";

test("one refresh for two charts and an identical query, stale when inputs change", () => {
  const book = blankBook("SELECT :date"),
    q = book.sections[0];
  book.parameters = [{ kind: "date", name: "date", choices: [] }];
  book.sections.push(section("chart", q.id), section("chart", q.id), section("query", "", q.text));
  const groups = queryGroups(
    book,
    book.sections.map((s) => s.id),
    { date: "2026-10-01" },
    "a",
  );
  assert.equal(groups.size, 1);
  assert.equal([...groups.values()][0].length, 2);
  assert.notEqual([...groups.keys()][0], queryKey(book, q, { date: "2026-12-01" }, "a"));
  assert.notEqual([...groups.keys()][0], queryKey(book, q, { date: "2026-10-01" }, "b"));
});
test("portable definition excludes results, binding, history, extra properties", () => {
  const b = blankBook("SELECT 1");
  const raw = {
    ...b,
    profile: "leak",
    token: "leak",
    rows: [["leak"]],
    sections: b.sections.map((s) => ({ ...s, result: "leak" })),
    parameters: [{ kind: "text", name: "p", choices: [], value: "leak" }],
  };
  assert.ok(!JSON.stringify(definition(raw)).includes("leak"));
  assert.throws(() => definition({ ...b, version: 2 }));
  for (const id of ["constructor", "toString", "__proto__"]) {
    assert.throws(() => definition({ ...b, sections: [{ ...b.sections[0], id }] }));
  }
  assert.throws(() => definition({ ...b, sections: [...b.sections, ...b.sections] }));
});
test("observations use signed change and handle zero denominators", () => {
  assert.equal(change(120, 90), -25);
  assert.equal(change(0, 90), undefined);
});

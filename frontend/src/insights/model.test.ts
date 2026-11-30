import test from "node:test";
import assert from "node:assert/strict";
import { dayRange, fmtBytes, niceScale, productLabel, records, sqlPreview, stackDaily } from "./model.ts";

test("records keys rows by column", () => {
  const r = records({ columns: [{ name: "a" }, { name: "b" }], rows: [["1", null]] });
  assert.deepEqual(r, [{ a: "1", b: null }]);
  assert.deepEqual(records(null), []);
});

test("dayRange is inclusive", () => {
  assert.deepEqual(dayRange("2026-02-27", "2026-03-01"), ["2026-02-27", "2026-02-28", "2026-03-01"]);
});

test("stackDaily folds small products into Other and fills gaps", () => {
  const rows = [
    { usage_date: "2026-01-01", product: "SQL", cost: "10" },
    { usage_date: "2026-01-01", product: "JOBS", cost: "5" },
    { usage_date: "2026-01-03", product: "A", cost: "1" },
    { usage_date: "2026-01-03", product: "B", cost: "1" },
    { usage_date: "2026-01-03", product: "C", cost: "0.5" },
  ];
  const s = stackDaily(rows, "cost", "2026-01-01", "2026-01-03", 2);
  assert.deepEqual(s.series, ["SQL", "JOBS", "Other"]);
  assert.equal(s.days.length, 3);
  assert.deepEqual(s.values[1], [0, 0, 0]);
  assert.deepEqual(s.values[2], [0, 0, 2.5]);
  assert.equal(s.grand, 17.5);
});

test("stackDaily keeps a lone extra product instead of an Other of one", () => {
  const rows = [
    { usage_date: "2026-01-01", product: "A", cost: "3" },
    { usage_date: "2026-01-01", product: "B", cost: "2" },
    { usage_date: "2026-01-01", product: "C", cost: "1" },
  ];
  assert.deepEqual(stackDaily(rows, "cost", "2026-01-01", "2026-01-01", 2).series, ["A", "B", "C"]);
});

test("formatting helpers", () => {
  assert.equal(productLabel("MODEL_SERVING"), "Model serving");
  assert.equal(fmtBytes(1536), "1.5 KB");
  assert.equal(sqlPreview("-- hi\nSELECT  1\n FROM t"), "SELECT 1 FROM t");
  assert.deepEqual(niceScale(83), { max: 100, step: 25 });
});

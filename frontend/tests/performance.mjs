// Run separately from the concurrent unit tests. These are local operations
// on synthetic data already in memory. No network or DOM time is included.
import assert from "node:assert/strict";
import { match, rankHits } from "../src/data/search.ts";
import { initialLayout, visibleRows } from "../src/sql/explore.ts";

function benchmark(name, operation, verify) {
  function trial() {
    const start = performance.now();
    const result = operation();
    const elapsed = performance.now() - start;
    verify(result);
    return elapsed;
  }
  const cold = trial();
  const warm = Array.from({ length: 30 }, trial).sort((a, b) => a - b);
  const p95 = warm[Math.ceil(warm.length * 0.95) - 1];
  console.log(name, "cold", cold.toFixed(1), "ms, warm p95", p95.toFixed(1), "ms");
  if (p95 >= 500) process.exitCode = 1;
}

const tables = Array.from({ length: 50000 }, (_, i) => ({
  location: { catalog: "warehouse", schema: "main", table: "sales_" + String((i * 8191) % 50000).padStart(5, "0") },
  owner: "fixture",
  kind: "TABLE",
  comment: "",
  columns: [],
}));
benchmark(
  "First 50 matches among 50,000 names",
  () => rankHits(tables.map((table) => match(table, "sales_0")).filter(Boolean)).slice(0, 50),
  (hits) => {
    assert.equal(hits.length, 50);
    assert.equal(hits[0].location.table, "sales_00000");
    assert.equal(hits[49].location.table, "sales_00049");
  },
);

const rows = Array.from({ length: 10000 }, (_, i) => [String((i * 7919) % 10000)]);
const fields = [{ name: "units", type: "BIGINT" }];
const layout = initialLayout(fields);
layout.sort = { col: 0, direction: 1 };
benchmark(
  "Sort 10,000 BIGINT rows",
  () => visibleRows(fields, rows, layout),
  (sorted) => {
    assert.equal(sorted.length, 10000);
    assert.ok(sorted.every((row, index) => Number(row[0]) === index));
  },
);

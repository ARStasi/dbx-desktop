import { test } from "node:test";
import assert from "node:assert/strict";
import {
  catalogSnippet,
  isFavorite,
  matches,
  pickCurrent,
  placeBlock,
  schemaLayout,
  shownCatalogs,
  toggleFavorite,
  volumeOpenTarget,
} from "./catalogs.ts";

const all = ["hive_metastore", "main", "samples", "sandbox", "system"];

test("an empty selection shows every catalog", () => {
  assert.deepEqual(shownCatalogs(all, []), all);
});

test("a selection keeps catalog order and drops ones that no longer exist", () => {
  assert.deepEqual(shownCatalogs(all, ["sandbox", "gone", "main"]), ["main", "sandbox"]);
});

test("the saved catalog wins when it is still offered", () => {
  assert.equal(pickCurrent(all, "sandbox"), "sandbox");
});

test("falls back to main, then the first non-system catalog", () => {
  assert.equal(pickCurrent(all, "gone"), "main");
  assert.equal(pickCurrent(["system", "__internal", "dev"], ""), "dev");
  assert.equal(pickCurrent(["system"], ""), "system");
  assert.equal(pickCurrent([], "main"), "");
});

test("matching ignores case and surrounding space", () => {
  assert.ok(matches("Orders_Daily", " orders "));
  assert.ok(matches("anything", ""));
  assert.ok(!matches("customers", "ord"));
});

test("favorites toggle on and off and stay sorted", () => {
  let favs = toggleFavorite([], "sandbox");
  favs = toggleFavorite(favs, "main", "sales");
  favs = toggleFavorite(favs, "main");
  assert.deepEqual(favs, [{ catalog: "main" }, { catalog: "main", schema: "sales" }, { catalog: "sandbox" }]);
  assert.ok(isFavorite(favs, "main"));
  assert.ok(isFavorite(favs, "main", "sales"));
  assert.ok(!isFavorite(favs, "sandbox", "sales"));
  favs = toggleFavorite(favs, "main");
  assert.deepEqual(favs, [{ catalog: "main", schema: "sales" }, { catalog: "sandbox" }]);
});

test("a pinned schema does not count as its catalog being pinned", () => {
  assert.ok(!isFavorite([{ catalog: "main", schema: "sales" }], "main"));
});

test("schemaLayout groups only when both tables and volumes are present", () => {
  assert.equal(schemaLayout({ includeVolumes: true, tableCount: 3, volumeCount: 2 }), "grouped");
  assert.equal(schemaLayout({ includeVolumes: true, tableCount: 3, volumeCount: 0 }), "tables");
  assert.equal(schemaLayout({ includeVolumes: true, tableCount: 0, volumeCount: 2 }), "volumes");
  assert.equal(schemaLayout({ includeVolumes: true, tableCount: 0, volumeCount: 0 }), "empty");
  assert.equal(schemaLayout({ includeVolumes: false, tableCount: 3, volumeCount: 2 }), "tables");
  assert.equal(schemaLayout({ includeVolumes: true, tableCount: 2, volumeCount: 0, volumesError: true }), "grouped");
});

test("volumeOpenTarget keeps directories and trims file paths to their folder", () => {
  assert.equal(volumeOpenTarget("/Volumes/main/raw/landing", true), "/Volumes/main/raw/landing");
  assert.equal(volumeOpenTarget("/Volumes/main/raw/landing/sub/", true), "/Volumes/main/raw/landing/sub");
  assert.equal(volumeOpenTarget("/Volumes/main/raw/landing/file.csv", false), "/Volumes/main/raw/landing");
  assert.equal(volumeOpenTarget("/Volumes/main/raw/landing/sub/file.parquet", false), "/Volumes/main/raw/landing/sub");
});


test("tables insert a starter query in the editor's language", () => {
  const item = { kind: "table", catalog: "main", schema: "sales", table: "orders" } as const;
  assert.deepEqual(catalogSnippet(item, "sql"), { text: "SELECT * FROM main.sales.orders LIMIT 100;", block: true });
  assert.deepEqual(catalogSnippet(item, "python"), {
    text: 'df = spark.table("main.sales.orders")\ndisplay(df)',
    block: true,
  });
  assert.deepEqual(catalogSnippet(item, "text"), { text: "main.sales.orders", block: false });
});

test("table names that need quoting are quoted", () => {
  const item = { kind: "table", catalog: "dev-cat", schema: "s", table: "my table" } as const;
  assert.equal(catalogSnippet(item, "sql").text, "SELECT * FROM `dev-cat`.s.`my table` LIMIT 100;");
});

test("volumes and folders insert a listing", () => {
  const item = { kind: "volume", path: "/Volumes/main/raw/landing" } as const;
  assert.equal(catalogSnippet(item, "sql").text, "LIST '/Volumes/main/raw/landing';");
  assert.equal(catalogSnippet(item, "python").text, 'display(dbutils.fs.ls("/Volumes/main/raw/landing"))');
  assert.equal(catalogSnippet({ kind: "folder", path: "/Volumes/a/b/c/it's" }, "sql").text, "LIST '/Volumes/a/b/c/it\\'s';");
});

test("data files insert a read, other files their path", () => {
  const csv = { kind: "file", path: "/Volumes/main/raw/landing/orders.CSV" } as const;
  assert.equal(
    catalogSnippet(csv, "sql").text,
    "SELECT * FROM read_files('/Volumes/main/raw/landing/orders.CSV', format => 'csv', header => true) LIMIT 100;",
  );
  assert.equal(
    catalogSnippet(csv, "python").text,
    'df = spark.read.option("header", True).csv("/Volumes/main/raw/landing/orders.CSV")\ndisplay(df)',
  );
  assert.equal(
    catalogSnippet({ kind: "file", path: "/Volumes/a/b/c/$&x.parquet" }, "python").text,
    'df = spark.read.parquet("/Volumes/a/b/c/$&x.parquet")\ndisplay(df)',
  );
  assert.deepEqual(catalogSnippet({ kind: "file", path: "/Volumes/a/b/c/logo.png" }, "sql"), {
    text: "/Volumes/a/b/c/logo.png",
    block: false,
  });
});

test("columns, schemas and catalogs insert their name", () => {
  assert.deepEqual(catalogSnippet({ kind: "column", name: "order id" }, "sql"), { text: "`order id`", block: false });
  assert.equal(catalogSnippet({ kind: "schema", catalog: "main", schema: "sales" }, "python").text, "main.sales");
  assert.equal(catalogSnippet({ kind: "catalog", catalog: "main" }, "sql").text, "main");
});

test("a block goes on lines of its own", () => {
  assert.equal(placeBlock("Q;", "", ""), "Q;");
  assert.equal(placeBlock("Q;", "  ", ""), "Q;");
  assert.equal(placeBlock("Q;", "SELECT 1;", ""), "\nQ;");
  assert.equal(placeBlock("Q;", "", "SELECT 2;"), "Q;\n");
  assert.equal(placeBlock("Q;", "a\nSELECT 1;", "x\ny"), "\nQ;\n");
});

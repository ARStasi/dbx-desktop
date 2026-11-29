import { test } from "node:test";
import assert from "node:assert/strict";
import { isFavorite, matches, pickCurrent, shownCatalogs, toggleFavorite } from "./catalogs.ts";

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

import assert from "node:assert/strict";
import test from "node:test";
import {
  bookmarkDisplay,
  databricksVolumeUrl,
  fileKindInfo,
  formatBytes,
  normalizeVolumeInput,
  parseVolumePath,
  renameSelectEnd,
  sortEntries,
  volumeCrumbs,
} from "./paths.ts";

test("normalizeVolumeInput accepts full paths, lowercase prefix, backslashes, and dotted shorthand", () => {
  assert.equal(normalizeVolumeInput("/Volumes/main/raw/landing/"), "/Volumes/main/raw/landing");
  assert.equal(normalizeVolumeInput("/volumes/main/raw/landing/2026"), "/Volumes/main/raw/landing/2026");
  assert.equal(normalizeVolumeInput("main.raw.landing"), "/Volumes/main/raw/landing");
  assert.equal(normalizeVolumeInput("/Volumes/main/raw/landing\\sub\\a.csv"), "/Volumes/main/raw/landing/sub/a.csv");
  assert.equal(normalizeVolumeInput("/Volumes/main/raw"), "");
  assert.equal(normalizeVolumeInput("/Volumes/main/raw/vol/../other"), "");
  assert.equal(normalizeVolumeInput("/Workspace/Users/me"), "");
});

test("parseVolumePath and volumeCrumbs split volume root and subfolders", () => {
  const p = parseVolumePath("/Volumes/main/raw/landing/2026/q4");
  assert.ok(p);
  assert.equal(p.catalog, "main");
  assert.equal(p.schema, "raw");
  assert.equal(p.volume, "landing");
  assert.equal(p.volumeRoot, "/Volumes/main/raw/landing");
  assert.equal(p.parent, "/Volumes/main/raw/landing/2026");
  assert.equal(p.isRoot, false);

  const crumbs = volumeCrumbs(p.path);
  assert.deepEqual(
    crumbs.map((c) => [c.label, c.path, c.isVolumeRoot]),
    [
      ["landing", "/Volumes/main/raw/landing", true],
      ["2026", "/Volumes/main/raw/landing/2026", false],
      ["q4", "/Volumes/main/raw/landing/2026/q4", false],
    ],
  );
});

test("formatBytes formats readable sizes", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1536), "1.50 KB");
  assert.equal(formatBytes(12 * 1024 * 1024), "12.0 MB");
});

test("sortEntries keeps folders first and sorts naturally", () => {
  const items = [
    { path: "/Volumes/a/b/c/file10.csv", name: "file10.csv", isDir: false, size: 100, modified: 10, ext: "csv" },
    { path: "/Volumes/a/b/c/file2.csv", name: "file2.csv", isDir: false, size: 500, modified: 20, ext: "csv" },
    { path: "/Volumes/a/b/c/zeta", name: "zeta", isDir: true, size: 0, modified: 0, ext: "" },
    { path: "/Volumes/a/b/c/alpha", name: "alpha", isDir: true, size: 0, modified: 0, ext: "" },
  ];
  assert.deepEqual(
    sortEntries(items, "name", "asc").map((x) => x.name),
    ["alpha", "zeta", "file2.csv", "file10.csv"],
  );
  assert.deepEqual(
    sortEntries(items, "size", "desc").map((x) => x.name),
    ["zeta", "alpha", "file2.csv", "file10.csv"],
  );
});

test("helpers classify file kinds, bookmarks, URLs, and rename selection", () => {
  assert.equal(fileKindInfo(false, "parquet").queryable, true);
  assert.equal(fileKindInfo(false, "png").icon, "fileImage");
  assert.deepEqual(bookmarkDisplay("/Volumes/prod/sales/exports/daily"), {
    title: "exports / daily",
    subtitle: "prod.sales",
  });
  assert.equal(
    databricksVolumeUrl("https://adb-123.azuredatabricks.net/", "/Volumes/prod/sales/exports/sub"),
    "https://adb-123.azuredatabricks.net/explore/data/volumes/prod/sales/exports",
  );
  assert.equal(renameSelectEnd("report.final.csv", false), 12);
  assert.equal(renameSelectEnd(".hidden", false), 7);
  assert.equal(renameSelectEnd("folder.v1", true), 9);
});

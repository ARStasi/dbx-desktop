import assert from "node:assert/strict";
import test from "node:test";
import { parseVolumeDropEvent, volumeDropAttrs } from "./drop.ts";

test("volumeDropAttrs builds Wails drop-target attributes", () => {
  assert.deepEqual(volumeDropAttrs("prod", "/Volumes/main/raw/landing", "folder"), {
    "data-file-drop-target": "",
    "data-drop-view": "volumes",
    "data-drop-profile": "prod",
    "data-drop-dest": "/Volumes/main/raw/landing",
    "data-drop-kind": "folder",
  });
});

test("parseVolumeDropEvent matches profile and prefers target destDir over fallback", () => {
  const parsed = parseVolumeDropEvent(
    {
      files: ["/Users/me/a.csv", "", "/Users/me/folder"],
      profile: "prod",
      destDir: "/Volumes/main/raw/landing/sub",
    },
    "prod",
    "/Volumes/main/raw/landing",
  );
  assert.deepEqual(parsed, {
    files: ["/Users/me/a.csv", "/Users/me/folder"],
    destDir: "/Volumes/main/raw/landing/sub",
  });
});

test("parseVolumeDropEvent falls back to currentPath when target destDir is empty", () => {
  const parsed = parseVolumeDropEvent(
    {
      files: ["/Users/me/a.csv"],
      profile: "dev",
      destDir: "",
    },
    "dev",
    "/Volumes/main/raw/landing",
  );
  assert.deepEqual(parsed, {
    files: ["/Users/me/a.csv"],
    destDir: "/Volumes/main/raw/landing",
  });
});

test("parseVolumeDropEvent ignores drops for another workspace or empty file lists", () => {
  assert.equal(
    parseVolumeDropEvent(
      { files: ["/Users/me/a.csv"], profile: "staging", destDir: "/Volumes/a/b/c" },
      "prod",
      "/Volumes/a/b/c",
    ),
    null,
  );
  assert.equal(
    parseVolumeDropEvent({ files: [], profile: "prod", destDir: "/Volumes/a/b/c" }, "prod", "/Volumes/a/b/c"),
    null,
  );
  assert.equal(parseVolumeDropEvent(null, "prod", "/Volumes/a/b/c"), null);
});

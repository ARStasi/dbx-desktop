// From frontend/ on macOS run node tests/webview.mjs
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

async function render(entry) {
  const [{ output }] = await build({
    configFile: false,
    plugins: [
      react(),
      {
        name: "fixture",
        enforce: "pre",
        resolveId(id) {
          if (id === "@wailsio/runtime") return "\0fixture";
        },
        load(id) {
          if (id === "\0fixture")
            return `
          export const Call = {ByID: (...args) => window.fixture(...args)};
          export const Events = {On:()=>()=>{}}, Browser = {}, CancellablePromise = Promise;
        `;
        },
        transform(source, id) {
          if (id.includes("/bindings/dbx-desktop/") && id.endsWith("service.ts")) {
            return source.replace(/(export function (\w+)[^\n]+\n\s*return \$Call\.ByID\()\d+/g, '$1"$2"');
          }
        },
      },
    ],
    define: { "process.env.NODE_ENV": '"production"' },
    build: { write: false, lib: { entry, formats: ["iife"], name: "Fixture" } },
  });
  const css = output.find((x) => x.fileName.endsWith(".css")).source;
  const js = output.find((x) => x.type === "chunk").code;
  return `<!DOCTYPE html><style>${css}</style><main id="root"></main>
<script>
window.done = value => webkit.messageHandlers.done.postMessage(value);
window.onerror = message => done(String(message));
window.onunhandledrejection = event => done(String(event.reason));
${js.replaceAll("</script", "<\\/script")}
</script>`;
}
const dir = mkdtempSync(join(tmpdir(), "dbx-test-"));
try {
  const exe = join(dir, "webview");
  execFileSync("swiftc", ["tests/webview.swift", "-o", exe]);
  for (const entry of ["tests/app.tsx", "tests/workbook.tsx"]) {
    const html = await render(entry);
    for (const theme of ["light", "dark"]) {
      console.log("Testing", theme);
      execFileSync(exe, [theme], { input: html, stdio: ["pipe", "inherit", "inherit"] });
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

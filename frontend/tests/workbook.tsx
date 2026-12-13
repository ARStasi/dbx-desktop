import React from "react";
import ReactDOM from "react-dom/client";
import { Workbook } from "../src/workbook/Workbook";
import { loadCapabilities } from "../src/access/useCapabilities";
import "../src/styles.css";

const calls: string[] = [];
window.fixture = (name, query) => {
  if (name === "Capabilities") return Promise.resolve({ profile: "test", workspaceId: "12", user: "reader" });
  if (name !== "RunWorkbook" || !query.approved || query.warehouse !== "demo") throw Error("Unexpected call " + name);
  calls.push(name);
  return Promise.resolve({
    columns: [
      { name: "region", type: "STRING" },
      { name: "units", type: "BIGINT" },
    ],
    rows: [
      ["west", "2"],
      ["east", "10"],
      ["west", "3"],
    ],
    durationMs: 37,
    truncated: true,
  });
};
const wait = () => new Promise((resolve) => setTimeout(resolve, 70));
const find = (selector: string) => {
  const el = document.querySelector<HTMLElement>(selector);
  if (!el) throw Error("Missing " + selector);
  return el;
};
const assert = (ok: boolean, message: string) => {
  if (!ok) throw Error(message);
};
async function click(text: string) {
  const btn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent === text && !b.disabled);
  if (!btn) throw Error("Missing action " + text);
  btn.focus();
  btn.click();
  await wait();
  return btn;
}
async function test() {
  await loadCapabilities("test", 0, true);
  ReactDOM.createRoot(find("#root")).render(
    <React.StrictMode>
      <Workbook
        workspace={{ profile: { name: "test" }, meta: {} }}
        warehouses={[{ state: "RUNNING", name: "Demo", id: "demo" }]}
        seed={{ sql: "SELECT region, units FROM sales" }}
        onClose={() => {}}
      />
    </React.StrictMode>,
  );
  await wait();
  await click("+ chart");
  await click("+ chart");
  const select = find('[aria-label="Bind warehouse"]') as HTMLSelectElement;
  select.value = "demo";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await wait();
  const trigger = await click("Review refresh");
  assert(calls.length === 0, "query sent before review");
  await click("Cancel");
  assert(document.activeElement === trigger, "refresh focus lost");
  await click("Review refresh");
  await click("Run on warehouse");
  assert(calls.length === 1, "expected one reviewed query");
  assert(document.querySelectorAll("canvas").length === 2, "two charts should use the same data");
  assert(find("canvas").getAttribute("aria-label").includes("TRUNCATED"), "chart needs scope");
  assert(find("details tbody tr").textContent === "west5", "incorrect chart equivalent");
  const grid = find(".grid-scroll");
  grid.focus();
  for (const key of ["ArrowRight", "Enter"]) {
    grid.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key }));
    await wait();
  }
  assert(find("dialog[open] pre").textContent === "2", "keyboard inspection");
  await click("Close");
  assert(document.activeElement === grid, "inspector focus lost");
  await click("Chart");
  await click("Grid");
  await click("Reset view");
  assert(calls.length === 1, "local changes ran SQL");
  window.done("OK");
}
test().catch((e) => window.done(String(e) + " " + document.body.innerText.slice(0, 380)));

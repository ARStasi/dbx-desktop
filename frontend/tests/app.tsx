import React from "react";
import ReactDOM from "react-dom/client";
import App from "../src/App";
import "../src/styles.css";

const workspaces = ["alpha", "beta", "manual"].map((name, i) => ({
  profile: { name, host: "https://" + name + ".invalid" },
  meta: { manualConnect: i === 2, visibility: { hiddenViews: ["secrets"] } },
  active: i === 0,
}));
const table = {
  location: { catalog: "main", schema: "sales", table: "order" },
  owner: "user",
  kind: "TABLE",
  comment: "",
  columns: [{ name: "revenue", type: "BIGINT", comment: "" }],
};
const calls = [];
function result(method, profile, scope, id) {
  const user = "reader";
  const fetchedAt = Date.now();
  switch (method) {
    case "Snapshot":
    case "Watch":
      return [];
    case "ListWorkspaces":
      return workspaces;
    case "ExplorerPrefs":
      return { openWorkspaces: ["alpha", "beta", "manual"], splitProfile: "beta", showTabs: true };
    case "Status":
      return { cli: { found: true } };
    case "Connect":
      return { status: "connected", user };
    case "Capabilities":
      return {
        profile,
        user,
        workspaceId: profile === "alpha" ? "101" : "202",
        features: [
          { id: "data", available: true },
          { id: "jobs", available: true },
        ],
      };
    case "Overview":
      return {
        profile,
        user,
        failedRuns: [{ runId: "7", jobId: "5", name: profile + " load", state: "FAILED", endTime: fetchedAt }],
        fetchedAt,
      };
    case "JobActivity":
      return { rows: [], fetchedAt };
    case "InspectJob":
      return { row: { id: scope, name: profile.profile + " run", state: "FAILED", attempt: 0 }, tasks: [], fetchedAt };
    case "DiscoveryPage":
      return scope.schema ? { tables: [table], fetchedAt } : { names: [scope.catalog ? "sales" : "main"], fetchedAt };
    case "DiscoveryTable":
      return table;
    case "OperationsWarehouses":
      return [];
    default:
      return {};
  }
}
window.fixture = (...args) => {
  calls.push(args);
  return Object.assign(Promise.resolve(result(...args)), { cancel() {} });
};
const wait = () => new Promise((resolve) => setTimeout(resolve, 100));
const assert = (ok, message) => {
  if (!ok) throw Error(message);
};
async function click(text, selector = "body") {
  const button = Array.from(document.querySelectorAll(selector + " button")).find(
    (b) => b.textContent.trim().endsWith(text) && !b.disabled && b.getClientRects().length,
  );
  if (!button) throw Error("Missing " + text);
  button.click();
  await wait();
}
async function test() {
  ReactDOM.createRoot(document.getElementById("root")).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
  await wait();
  await wait();
  assert(!calls.some(([method, p]) => method === "Connect" && p === "manual"), "manual profile connected");
  await click("Inspect", ".slot-split");
  assert(
    calls.some(
      ([method, p, id]) => method === "InspectJob" && p.profile === "beta" && p.workspaceId === "202" && id === "7",
    ),
    "incorrect identity for run",
  );
  assert(!calls.some(([method, p]) => method === "InspectJob" && p.profile === "alpha"), "opened colliding run");
  assert(!document.querySelector(".slot-primary").innerText.includes("Secrets"), "hidden tab exposed");
  await click("Data Explorer", ".slot-primary");
  const input = document.querySelector('[aria-label="Search all visible metadata"]');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "revenue");
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await wait();
  await click("Search", ".slot-primary");
  const hit = document.querySelector(".data-result");
  assert(hit?.textContent.includes("Column · revenue"), "missing column-only match");
  hit.click();
  await wait();
  assert(document.querySelector(".slot-primary").innerText.includes("Open in SQL"), "missing query handoff");
  await click("Operations");
  assert(document.querySelector("h1") && document.body.innerText.includes("reporting"), "missing Operations");
  const picker = document.querySelector(".ops .page-head select");
  picker.value = "alpha";
  picker.dispatchEvent(new Event("change", { bubbles: true }));
  await wait();
  assert(document.querySelectorAll(".ops-targets input").length === 2, "unverified workspace in scope");
  assert(document.body.innerText.includes("No running warehouse"), "missing compute status");
  assert(
    !calls.some(([method]) => /RunQuery|RunWorkbook|Execute|Submit|StartWarehouse|OperationsReport/.test(method)),
    "unexpected compute",
  );
  window.done("OK");
}
test().catch((e) =>
  window.done(
    String(e) +
      " " +
      Array.from(new Set(calls.map((c) => c[0]))).join(",") +
      " " +
      document.body.innerText.slice(0, 520),
  ),
);

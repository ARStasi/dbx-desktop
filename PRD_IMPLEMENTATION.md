# Desktop PRD implementation and pilot notes

**Status · Local implementation, pending non-production pilot.** This covers the [December draft](PRD.md) and its [69 tickets](PRD_BACKLOG.csv). The checklist below separates the local evidence from outstanding release work. No Databricks account, customer data, hosted CI runner or production resource was used for the checks recorded here.

## Using the new workflows

- **Developer** — In Overview, choose **Inspect** for a failed run. Select a task in Jobs & Pipelines to inspect dependencies, previous duration, available logs and verified source. Review recovery separately. If the outcome is uncertain, refresh the remote history before you take any further action.
- **Analyst** — Open **Data Explorer**, search for a column or business term, then open an object. Browse metadata without compute. **Open in SQL** prepares a draft. Review the warehouse and run the draft explicitly. Use **Chart** or **Pivot** on the returned rows. Select **Workbook** to build a reusable analysis.
- **Admin** — In **Operations**, pick one reporting profile, check workspace IDs, select a running warehouse and review the complete UTC days in scope. Refresh reports explicitly. Inspect missing coverage before drawing conclusions. Rule previews and scheduled paid checks are separate choices.
- **Project author** — Use **Projects → Test** and **Compare** with bound stages. See [Project checks](PROJECT_CHECKS.md) for the manifest, runner prerequisites and deployment behavior.

## Rollout and scope

Use **Settings → Desktop features** to disable individual epics. These switches control the local interface. Workspace policy and the remote service still determine whether actions are allowed. F0 is shared infrastructure. Existing profiles default to Classic home. Opening a file or changing home perspective does not authorize a query. Save edits before disabling a view. Turning off views leaves files on disk. Existing required project checks still apply when the test UI is hidden.

Pilot read-only paths first. Start with test identities and synthetic resources in non-production. Leave alert scheduling off and withhold write access until identity, scope and coverage checks pass. Enable one mutation class at a time with a separate test target. Record the workspace, app version, access level, observed timestamps, outcome and any fallback for each run. Keep logs, credentials and raw results out of the record.

### Implemented boundaries

| Epic | Scope and remaining verification |
| --- | --- |
| F0 | Profile, user and workspace checks protect new resource links. Unverified targets are restricted. In-flight identity checks and reporting reads are shared. Verify account-specific access revocation, throttling, multiple aliases, two-pane focus and session restoration with the actual client. |
| D1 | Recovery includes cancel, rerun using reviewed current job defaults, eligible task repair and starting a pipeline update. Source opening requires a verified compatible workspace path. Unknown revisions, ambiguous source bindings and unsupported actions use the remote handoff. Verify real job permissions, attempt history, logs and pipeline support. |
| A1 | Search progressively pages selected catalogs with up to three reads at once and pauses every 250 requests. Columns, comments, tags and freshness depend on what the caller can see. Preview and profiling require a separate compute decision. Validate catalog size and metadata coverage. |
| A2 | Local charts and pivots summarize visible returned rows. Numeric summaries use JavaScript numbers. Use SQL for exact high-precision totals. CSV writes a companion scope file and escapes formula-like cells. XLSX uses literal strings and a separate scope sheet. Check target spreadsheet readers and PNG rendering. |
| O1 | One reporting identity per view and up to 100 selected IDs. Scope defaults to seven complete UTC days. Historical, live and regional observations have separate freshness. Verify system-table boundaries and delays. |
| D2 | Named required checks are opt-in. Direct deployment checks saved inputs and identity. CI runs configured checks in the generated stage job. History is local and external promotion status can be incomplete. Test the deployed workflow, environment protection, cancellation and schema cleanup before relying on them. |
| D3 | Explicitly map one resource pair at a time. Comparisons cover selected fields and authorized evidence. Approve aggregate queries independently. Unknown or incomplete access cannot establish deletion. Verify mapping, grant visibility and asymmetric permissions. |
| O2 | Estimates use available list prices. Validate corrections, effective dates, allocation, complete-day assumptions and utilization coverage against reporting data. No negotiated rates or automatic remediation. |
| O3 | Query grouping uses basic literal normalization. Validate unusual SQL syntax and changed compute. Deadline checks use local same-day weekday schedules. Verify DST, overnight and exceptional schedules independently. |
| X1 | Developer, Analyst, Admin and ordered Custom homes are local. Recent workbook paths and resource links are session-scoped. Recent links are rechecked. New quick jump uses names, tags and commands, omitting SQL text. Verify persistence across upgrades and authorization changes. |
| X2 | Monitoring runs only in a running app with an eligible session. Job watches inspect the most recent page of up to 25 runs started in the past day. Paid scheduling is opt-in and requires a running warehouse. Test packaged tray behavior, notification denial, sleep and resume. |
| A3 | Portable version 1 .dbxbook files store definitions. Review SQL, notes and choices for sensitive text before sharing. Runtime values, bindings and returned rows stay out. Bind a running warehouse and approve refresh. The validator accepts a narrow single SELECT subset without comments, CTEs or semicolons. |
| A4 | One CSV, JSON or Parquet file per import. Creation is limited to a new managed table. CSV starts with string fields. Verify conversion and inference with representative files. Uploaded artifacts remain in place because the current path-based deletion cannot guarantee removal of only the exact uploaded version. |
| D4 | Completion uses permitted catalog context. Optional local Python analysis depends on available tooling. Search and replace operates on saved files with time-limited undo. Session inspection is explicit and limited to supported Python runtime metadata. No data samples are fetched. |
| O4 | Governance reviews cover the selected object, locally configured tag requirements, visible memberships, accessible grants and selected audit evidence. Verify principal visibility and inherited paths. No permission changes are issued. |
| X3 | Direct table-level evidence is bounded to 90 UTC days, ten nodes and ten pages per node. Job and run links need verified evidence. Missing column-level evidence remains uncertain. No inferred task or deployment binding. |
| A5 | Manual investigation plans, reviewed workbook SQL, charts and numeric change calculations are available. Guided Genie execution and aggregate sharing remain disabled because the current CLI integration cannot guarantee a draft-only session. No assistant context is sent by this workflow. |

## Local verification

Reference system used for the performance fixture was an Apple M5 Pro running macOS 27.2.1, Node 26.0.0 and Go 1.27.4. Run these checks from the repository root. The WebView harness needs macOS with Swift and WebKit.

```sh
wails3 generate bindings -clean=true -ts -i
go test . ./internal/...
(cd frontend && npm test && npm run build)
go vet . ./internal/...
go test -race . ./internal/...
(cd frontend && node tests/performance.mjs && node tests/webview.mjs)
```

Observed on 13 December 2026 with synthetic inputs and local files

- Wails bindings regenerated successfully. Go tests and race checks passed across 21 packages. Go vet and the tracked-file whitespace check passed.
- All 141 frontend tests passed. TypeScript and the production Vite build passed. Both WebView fixtures passed in both appearances.
- The app compiled for macOS arm64 and cross-compiled for Windows amd64. The Windows executable has not been run. These were development checks without signing, installer validation or tray testing.
- Build warnings remain for the size of the main frontend bundle and for native macOS objects built against a newer OS than the deployment target. Check launch behavior on the oldest supported macOS before distribution.

The performance fixture uses deterministic in-memory data, one cold run and 30 warm trials. The warm result is the 29th ordered observation. The 500 ms target applies to each warm p95. Network, warehouse, rendering and user interaction times are excluded and remain unmeasured.

| Local operation | Cold | Warm p95 |
| --- | ---: | ---: |
| First 50 matches across 50,000 names | 38.4 ms | 22.0 ms |
| Sort 10,000 shuffled BIGINT rows | 3.6 ms | 3.5 ms |

The WebView harness replaces the native service bridge with synthetic responses. It exercises two profiles with colliding run IDs, a manual profile, hidden Secrets, a column match in an unopened schema, the SQL handoff button, Operations scope and stopped compute. A second fixture exercises review, cancellation, focus restoration, one query shared by two charts, chart data and scope, keyboard inspection and local-only view changes. Both fixtures ran in light and dark appearance.

## Acceptance checklist

Each ID below maps to a verification scenario from the backlog. The linked automated tests cover parts of each epic. The scenarios are **pending manual acceptance**, including those with synthetic coverage. For each epic, also run the [shared release checks](PRD.md#release-checks-and-pilot) and the acceptance scenarios in the linked PRD section. Include empty, denied, timeout, cancellation, scope-change and retry cases where applicable.

For R1, record baseline and candidate time, waits, mistakes and external handoffs for five people per persona where possible. Target four independent successes per five, no cross-workspace actions and no mistaken claims about partial results. For R2, demonstrate a blocked deployment, two charts from one refresh and one incident after five duplicate observations. For R3, trace a finding, verify a producer and identify a missing access prerequisite. Windows, signed macOS, tray and live workspace validation are outstanding.

### R1 · [F0 · Shared desktop behavior](PRD.md#f0--shared-desktop-behavior)

Local coverage includes [verified_test.go](verified_test.go), [resource.test.ts](frontend/src/shared/resource.test.ts), [app.tsx](frontend/tests/app.tsx).

- [ ] **F0.1** Open identical job IDs on two profiles and verify Back restores the original scope and scroll.
- [ ] **F0.2** Call a denied action through Go and confirm zero upstream writes.
- [ ] **F0.3** Change users during a request and verify no stale result appears under the new identity.
- [ ] **F0.4** Simulate a lost response after submission and verify the app offers reconciliation without retry.
- [ ] **F0.5** Throttle an in-flight read, cancel it and inspect diagnostics for fixture secrets and rows.

### R1 · [D1 · Job and pipeline recovery](PRD.md#d1--job-and-pipeline-recovery)

Local coverage includes [jobservice_test.go](jobservice_test.go), [app.tsx](frontend/tests/app.tsx).

- [ ] **D1.1** Star a job, switch profiles, return and confirm filters, pagination and the watch list are scoped correctly.
- [ ] **D1.2** Inspect the middle failure in a three-task chain with log access denied and confirm dependent states remain visible.
- [ ] **D1.3** Offer a choice for duplicate names and open the verified revision when evidence exists.
- [ ] **D1.4** Repair a failed task once, follow the new attempt and preserve the original failure.

### R1 · [A1 · Data discovery and profiling](PRD.md#a1--data-discovery-and-profiling)

Local coverage includes [search.test.ts](frontend/src/data/search.test.ts), [discovery_test.go](internal/discovery/discovery_test.go), [app.tsx](frontend/tests/app.tsx).

- [ ] **A1.1** Find an exact column match in an unexpanded schema without starting compute.
- [ ] **A1.2** Cancel a broad search midway and verify a later narrow result cannot be replaced.
- [ ] **A1.3** Open a table with a reserved name and confirm the new SQL uses the quoted qualified name.
- [ ] **A1.4** Check a known null count and verify browse-only users see no samples.

### R1 · [A2 · Interactive results and charts](PRD.md#a2--interactive-results-and-charts)

Local coverage includes [explore.test.ts](frontend/src/sql/explore.test.ts), [resultfile_test.go](internal/resultfile/resultfile_test.go), [workbook.tsx](frontend/tests/workbook.tsx).

- [ ] **A2.1** Sort 2 before 10 and verify clearing filters restores the original typed values.
- [ ] **A2.2** Check a regional pivot total against its fixture and verify the chart does not issue another query.
- [ ] **A2.3** Filter a capped result to 200 rows and verify both counts appear before opening an aggregation draft.
- [ ] **A2.4** Inspect each export for matching rows and scope, then rerun without the selected measure and check invalidation.

### R1 · [O1 · Cross-workspace operations](PRD.md#o1--cross-workspace-operations)

Local coverage includes [model.test.ts](frontend/src/operations/model.test.ts), [operationsservice_test.go](operationsservice_test.go), [operations_test.go](internal/insights/operations_test.go), [app.tsx](frontend/tests/app.tsx).

- [ ] **O1.1** Choose one group containing aliases and confirm each workspace ID contributes once.
- [ ] **O1.2** Compare two workspaces with unequal coverage and independent historical and live timestamps.
- [ ] **O1.3** Follow a failed run into D1 and return to the original sort order and time range.
- [ ] **O1.4** Sum 80 and 20 DBUs across two workspaces with one alias and check the total is 100.

### R2 · [D2 · Project tests and deployment evidence](PRD.md#d2--project-tests-and-deployment-evidence)

Local coverage includes [projectchecks_test.go](projectchecks_test.go), [checks_test.go](internal/projects/checks_test.go).

- [ ] **D2.1** Clone a fixture and inspect the test plan without executing code or requiring another user's profile name.
- [ ] **D2.2** Cancel during a test and verify a pre-existing schema survives and any incomplete cleanup is reported.
- [ ] **D2.3** Change one tested file after a pass and demonstrate direct and CI gates both prevent stale deployment.
- [ ] **D2.4** Run a failed deploy after success and check the last deployed revision remains unchanged.

### R2 · [D3 · Environment comparison](PRD.md#d3--environment-comparison)

Local coverage includes [projecttools_test.go](projecttools_test.go), [drift.test.ts](frontend/src/projects/drift.test.ts).

- [ ] **D3.1** Map two different catalog names and verify an ambiguous pairing requires a choice.
- [ ] **D3.2** Detect a removed column and a changed dependency while ignoring volatile IDs and never reading secret values.
- [ ] **D3.3** Deny a target schema and verify the diff shows unknown without suggesting deletions.
- [ ] **D3.4** Approve just one side and verify no query runs on the other side and no source rows move across targets.

### R2 · [O2 · Costs, forecasts and attribution](PRD.md#o2--costs-forecasts-and-attribution)

Local coverage includes [trends.test.ts](frontend/src/operations/trends.test.ts), [operations_test.go](internal/insights/operations_test.go).

- [ ] **O2.1** Reconcile 60 and 25 allocated units plus 15 unallocated and keep unpriced usage visible.
- [ ] **O2.2** Check a 3,000 DBU projection after ten complete 100-DBU days in a 30-day month.
- [ ] **O2.3** Confirm a 100-to-145 increase triggers the default rule and 5-to-9 does not.
- [ ] **O2.4** Check zero successes produce no unit price and a suggested investigation causes no compute change.

### R2 · [O3 · Performance regressions](PRD.md#o3--performance-regressions)

Local coverage includes [trends.test.ts](frontend/src/operations/trends.test.ts), [operationsservice_test.go](operationsservice_test.go).

- [ ] **O3.1** Group statements differing only by literals and separate similar statements from another workspace.
- [ ] **O3.2** Verify the 120-to-180 second cohort signals a regression with five observations and abstains with four.
- [ ] **O3.3** Increase queue time alone and verify the explanation keeps execution time flat.
- [ ] **O3.4** Evaluate a scheduled job across a daylight-saving change against the displayed local deadline.

### R2 · [X1 · Personal home and navigation](PRD.md#x1--personal-home-and-navigation)

Local coverage includes [perspectives.test.ts](frontend/src/shared/perspectives.test.ts), [workbookservice_test.go](workbookservice_test.go).

- [ ] **X1.1** Select Admin with restricted access and verify hidden sections stay hidden.
- [ ] **X1.2** Open a recent resource from each perspective and verify the original workspace and resource.
- [ ] **X1.3** Change perspectives during a query and confirm the result survives and preferences persist on restart.
- [ ] **X1.4** Navigate by keyboard and confirm revoked items disappear from suggestions.

### R2 · [X2 · Rule-based desktop alerts](PRD.md#x2--rule-based-desktop-alerts)

Local coverage includes [alerts.test.ts](frontend/src/operations/alerts.test.ts), [operationsservice_test.go](operationsservice_test.go).

- [ ] **X2.1** Preview a budget rule against a fixture and confirm no live watch is enabled automatically.
- [ ] **X2.2** Attempt an opted-in check with stopped compute and verify it pauses without starting a warehouse.
- [ ] **X2.3** Replay one failed attempt five times and confirm one incident with a separate record for the next attempt.
- [ ] **X2.4** Deny system notifications, suspend and resume, then inspect in-app history and visible coverage gaps.

### R2 · [A3 · Reusable analysis workbooks](PRD.md#a3--reusable-analysis-workbooks)

Local coverage includes [workbook.tsx](frontend/tests/workbook.tsx), [model.test.ts](frontend/src/workbook/model.test.ts), [query_test.go](internal/workbook/query_test.go), [workbookservice_test.go](workbookservice_test.go).

- [ ] **A3.1** Bind two visualizations to one query and verify deletion warns about broken references.
- [ ] **A3.2** Enter an invalid date and confirm execution is blocked before submission.
- [ ] **A3.3** Change one shared input and verify two dependent charts refresh from one query.
- [ ] **A3.4** Reopen on another machine, confirm no automatic run or saved rows and require rebinding.

### R2 · [A4 · File-to-table wizard](PRD.md#a4--file-to-table-wizard)

Local coverage includes [import_test.go](internal/discovery/import_test.go), [importservice_test.go](importservice_test.go).

- [ ] **A4.1** Choose an existing Parquet object and confirm no second upload.
- [ ] **A4.2** Check quoted delimiters and preserve leading zeros by overriding a column to string.
- [ ] **A4.3** Introduce a destination collision during review and verify the existing table is untouched.
- [ ] **A4.4** Cancel after upload and retry using the same verified path without duplicating the file.

### R3 · [D4 · Code navigation and diagnostics](PRD.md#d4--code-navigation-and-diagnostics)

Local coverage includes [identifiers.test.ts](frontend/src/sql/identifiers.test.ts), [outline.test.ts](frontend/src/notebook/outline.test.ts), [projecttools_test.go](projecttools_test.go), [kernel_test.go](internal/pykernel/kernel_test.go).

- [ ] **D4.1** Switch stages and confirm restricted and old-stage suggestions disappear.
- [ ] **D4.2** Change a file externally during replacement and verify it is skipped and other edits can be undone.
- [ ] **D4.3** Remove the local service and verify the app still edits and runs without installing anything.
- [ ] **D4.4** Restart the session and confirm stale variables disappear without collecting any data rows.

### R3 · [O4 · Access explanations and governance](PRD.md#o4--access-explanations-and-governance)

Local coverage includes [governanceservice_test.go](governanceservice_test.go), [evidence.test.ts](frontend/src/data/evidence.test.ts).

- [ ] **O4.1** Show a known inherited grant path with its source and parent objects.
- [ ] **O4.2** Hide group membership and verify the path becomes incomplete without querying another user's data.
- [ ] **O4.3** Check one visible untagged object yields one finding and an invisible object yields none.
- [ ] **O4.4** Inspect a redacted comparison and verify no permission changes are submitted.

### R3 · [X3 · Lineage and change impact](PRD.md#x3--lineage-and-change-impact)

Local coverage includes [governance_test.go](internal/discovery/governance_test.go), [evidence.test.ts](frontend/src/data/evidence.test.ts).

- [ ] **X3.1** Expand a cyclic fixture with repeated observations and confirm no duplicate edges or unbounded calls.
- [ ] **X3.2** Resolve an observed job binding and leave a similarly named unverified revision unlinked.
- [ ] **X3.3** Display one producer cost once across three output tables and label missing freshness evidence.
- [ ] **X3.4** Remove column evidence and verify the review labels table-level uncertainty without exposing hidden consumers.

### R3 · [A5 · Guided analysis with Genie](PRD.md#a5--guided-analysis-with-genie)

Local coverage includes [model.test.ts](frontend/src/workbook/model.test.ts), [query_test.go](internal/workbook/query_test.go).

- [ ] **A5.1** Offer gross and net definitions for one metric and obtain a choice before computing a result.
- [ ] **A5.2** Decline generated SQL and verify no execution, including instructions embedded in metadata.
- [ ] **A5.3** Verify a decrease from 120 to 90 is reported as 25 percent and a zero denominator as undefined.
- [ ] **A5.4** Open a saved investigation elsewhere and require source binding and an explicitly approved refresh.

# dbx-desktop product requirements

**Execution handoff · 12 December 2026 · Draft 1.0 · Baseline 0de735d**

[Delivery map](#delivery-map) · [Release checks](#release-checks-and-pilot) · [Engineering kickoff](#engineering-kickoff) · [Ticket backlog](PRD_BACKLOG.csv)

## Product direction

A developer can deploy a job but has to leave the app to investigate a failed task. An analyst can query a table but may miss it entirely if its schema has never been opened. A platform admin can read several reports but must piece together which workspace needs attention and why. These are the first three problems to solve.

### First release

| User | Workflow to deliver | Evidence of success |
| --- | --- | --- |
| Developer | Open a failed run, isolate the task, inspect the error, open verified source and follow a repair. | The developer identifies the failure and follows the resulting attempt without losing the original run. |
| Analyst | Search across unopened schemas, inspect a table, query it and chart the result. | The analyst can reproduce the answer and tell whether the chart covers all returned data. |
| Platform admin | Compare selected workspaces, identify an exception and drill into the underlying evidence. | The admin can name the affected workspace, the reason and any gaps in coverage. |

### How to use this document

- **Start with F0.** Assign the shared work once. Then run the developer, analyst and operations tracks in parallel. The delivery map gives the order within each track.
- **Create one epic per ID.** Each numbered requirement is a ticket. Copy its epic's acceptance scenarios and the shared release checks into the ticket set. Use PRD_BACKLOG.csv for ticket titles and individual verification steps. Release labels indicate sequence.
- **Treat defaults as proposed decisions.** They let engineering start without assuming an enterprise deployment model. The final section identifies the decisions that need real workspace evidence.
- **Use this file for new scope.** The baseline is a source review of the checkout at 0de735d. Existing specifications provide background. No live account behavior, user research results or delivery estimates are implied.

### Boundaries

Keep the existing Go/Wails and React desktop application, local files, CLI authentication, Git workflows and workspace settings. Route specialized administration to the existing Databricks experience. Exclude a hosted collaboration service, a new identity store, autonomous production changes and a general-purpose BI publishing platform.

## Delivery map

**R1** delivers the three complete workflows. **R2** adds repeatability, comparison and proactive detection. **R3** adds deeper analysis and governance. Complete each dependency before shipping its dependent epic. Teams can build against agreed fixtures earlier.

| Epic | Deliverable | Depends on |
| --- | --- | --- |
| F0 | Shared resource links, access and operation states | Existing app |
| D1 | R1 · Job and pipeline monitoring and recovery | F0 |
| A1 | R1 · Data discovery and profiling | F0 |
| A2 | R1 · Interactive SQL results and charts | F0, A1 for end-to-end test |
| O1 | R1 · Cross-workspace operations | F0, D1 for run links |
| D2 | R2 · Project tests and deployment evidence | F0, D1 |
| D3 | R2 · Environment comparison | F0, A1, D2 for deployment links |
| O2 | R2 · Costs, forecasts and attribution | O1 |
| O3 | R2 · Performance regressions | O1, D1 |
| X1 | R2 · Personal home and navigation | D1, A1, A2, O1 |
| X2 | R2 · Rule-based desktop alerts | D1, O1, O2, O3 |
| A3 | R2 · Reusable analysis workbooks | A2 |
| A4 | R2 · File-to-table wizard | A1 |
| D4 | R3 · Code navigation and diagnostics | A1, D2 |
| O4 | R3 · Access explanations and governance | A1, O1 |
| X3 | R3 · Lineage and change impact | D1, D2, A1, O2, O4 |
| A5 | R3 · Guided analysis with Genie | A1, A2, A3 |

### Assignment and sequencing

Suggested ownership gives F0 and X1 to desktop, D1-D4 to developer tools, A1-A5 to analytics and O1-O4 plus X2 to platform. Assign one integration owner for X3.

Within R1, deliver the read-only run inspector before recovery controls. Deliver metadata search and result exploration independently, then join them through Open in SQL. Start operations with two fixture workspaces and connect to live sources after scope and identity checks pass.

## F0 · Shared desktop behavior

**Shared outcome**

Open any item from an overview, comparison, alert or result in the right workspace, under the right identity, with clear evidence of what the app knows.

### Requirements

- **F0.1** Define a resource reference with connection/profile, verified workspace identity, resource kind, stable ID or qualified name, and optional parent, attempt and time range. Include account or metastore scope where needed. Treat display names as labels. Resolve project and stage separately. Back restores the previous filters and scroll position.
- **F0.2** Reuse access probes, hidden views and manual-connect choices. Distinguish allowed, denied and unknown by operation. Enforce workspace policy again in the Go service for new actions. Never infer authorization from a persona, cached result, visible button or another profile. Explain unavailable features in Your access.
- **F0.3** Return source, scope, fetched time, latest observed event time when known, coverage, truncation and errors with each section. Show loading, empty, partial, stale, denied and retry states independently. Drop late responses after a scope change. Purge sensitive cached results when the active identity loses access or changes.
- **F0.4** Make metadata browsing compute-free. Show target, operation and compute before paid execution. Honor existing compute-start, strict, production, read-only and promotion policies. Require explicit confirmation for recovery and mutations. Never silently retry a mutation after an ambiguous response.
- **F0.5** Use bounded, cancellable requests. Share in-flight reads within the same identity and scope. Back off on throttling. Suspend hidden-page polling except for opted-in watches. Keep new caches in memory by default. Persist only necessary preferences, definitions and sanitized history. Keep tokens, secret values, row samples and raw logs out of new diagnostics and notifications.

### Acceptance scenarios

- Open an item in workspace B while workspace A has the same numeric ID and a running query. The item opens in B. Back restores A with its result intact. A late response from A cannot populate B.
- A denied section explains the restriction. A timed-out section offers retry. Other sections remain usable. A manual-connect profile stays offline until selected and connected.
- Invoke a disallowed recovery through the service directly. It fails before any remote change. A timed-out allowed request shows an unknown outcome and offers reconciliation.

### Reuse

Start in `frontend/src/App.tsx`, `frontend/src/workspaces/`, `accessservice.go`, `internal/access/`, `clients.go` and `internal/settings/`. Extend existing bindings through generation.

## D1 · Job and pipeline recovery

**R1 · Developer and platform admin**

A failed run should lead to the failed task, its source and a deliberate recovery action.

**Current app** · Overview lists recent failed runs and links out. Projects can author and run resources. Insights reports historical reliability. This epic adds live investigation and recovery.

### Requirements

- **D1.1** Add Jobs & Pipelines to the workspace and link Overview failures to it. Offer Jobs, Runs and Pipelines lists with search, owner, watched items, time range and state filters. Let users star jobs locally per workspace. Default Runs to the past 24 hours. Show schedules, last outcome and active attempts. Paginate and preserve filters. Refresh visible active runs every 30 seconds, with manual refresh.
- **D1.2** Open a run with attempt history, parameters with sensitive values suppressed, timing, task graph and accessible task table. Select a task to see its state, dependencies, available error and bounded log excerpt. Show the last successful duration alongside it. Show pipeline update state, failing step and available events separately.
- **D1.3** Resolve task source via an explicit bundle resource binding, verified path or workspace object ID. Open the corresponding project or workspace file. Warn when the local revision differs or is unknown. If ambiguous, offer choices or Open in Databricks. Let the user review redacted context before invoking existing Fix with Genie.
- **D1.4** Offer cancel, rerun with reviewed parameters, repair eligible tasks and start a pipeline update where supported. Refresh eligibility immediately before submission. Preview target, affected tasks including downstream work, compute and possible duplicate writes. Track the resulting run or update and preserve the original attempt. Keep local CLI cancellation separate from remote cancellation.

### Acceptance scenarios

- A three-task chain fails in the middle. Selecting its failure shows the error and skipped dependent. Repair shows the affected tasks, submits once on confirmation and follows the new attempt. Original and repaired outcomes stay distinct.
- An expired session, unsupported task or denied log leaves available status visible. A completed run cannot be cancelled from a stale screen. A read-only profile can inspect permitted runs without recovery controls.
- Two projects contain the same filename. Without a verified binding, clicking source never silently chooses one. A failed pipeline update opens its own event view.

### Reuse

Extend `workspaceservice.go` and `frontend/src/Overview.tsx`. Integrate with `frontend/src/projects/`, `internal/bundles/` and the existing notebook and Genie views.

## A1 · Data discovery and profiling

**R1 · Analyst and developer**

Find a trustworthy dataset even when its catalog and schema have never been expanded.

**Current app** · The catalog tree loads children on demand, filters opened nodes, pins favorites and inserts identifiers. Workspace Explorer generates a starter query. Keep those shortcuts.

### Requirements

- **A1.1** Add Data Explorer and a Search all visible metadata action to the tree. Search permitted table, view and column names plus available comments and tags across the selected catalogs. Honor visibility settings. Rank exact names, prefixes and description matches in that order. Show qualified names, object types and match reasons.
- **A1.2** Return the first page progressively. Allow cancel, retry and narrowing by catalog, schema, type and owner. Prefer scoped metadata search. If unavailable, page through the selected scope with bounded concurrency. Show searched versus pending scope. Never describe a partial search as exhaustive.
- **A1.3** Open an object page with description, owner, tags, columns, types, comments, declared keys and available freshness evidence. Label schema modification and data refresh separately. Support favorite, copy qualified name, Open in SQL and Open in Databricks. Keep metadata-only access useful.
- **A1.4** Offer explicit Preview and Profile actions. Default preview to at most 100 rows within the workspace cap. Profile selected columns for nulls, distinct values and type-appropriate ranges. Show generated SQL, warehouse, sample method and scope before execution. Mark estimates. A result limit alone does not bound the work performed by the warehouse.

### Acceptance scenarios

- Search for a column in an unopened schema. Its table appears with the matching column highlighted. Cancelling an older search cannot overwrite a newer one. No warehouse starts during search.
- A user with browse-only access sees permitted metadata and the reason sampling is unavailable. A timed-out catalog shows partial coverage with a targeted retry.
- Open a table containing spaces or reserved words in SQL. The generated query uses the correct quoted identifier and workspace. An explicitly approved sample labels its size and origin.

### Reuse

Extend `frontend/src/sql/CatalogTree.tsx`, `frontend/src/sql/catalogStore.ts`, `frontend/src/workspaces/WorkspaceExplorer.tsx` and `sqlservice.go`. A local tree cache alone cannot satisfy A1.1.

## A2 · Interactive results and charts

**R1 · Analyst**

Turn SQL output into an interpretable chart and preserve the exact scope of the answer.

**Current app** · A virtualized result grid, CSV export, query history and a configurable row cap up to 10,000. Keep plain SQL files readable outside the app.

### Requirements

- **A2.1** Add typed sorting, column filters, search, column resizing, hide and pin, range selection, copy with headers and Reset view. Preserve raw values for copy. Distinguish nulls, empty strings, numbers, dates and text. Handle duplicate column labels by ordinal. Open nested values in a read-only inspector.
- **A2.2** Add Grid, Chart and Pivot views over the same immutable execution result. Support bar, line and scatter charts with editable axes, aggregation, grouping and labels. Pivot supports one row field, one column field and count, sum or average. Explain incompatible types and excessive category counts. Provide a table equivalent.
- **A2.3** Display statement time, returned and visible row counts, active filters and any truncation in every view and export. Label local summaries as applying to returned rows. When truncated, offer a separate editable aggregation query for supported SELECT statements. Require explicit Run. Otherwise offer the original SQL for editing.
- **A2.4** Export visible rows to CSV or XLSX and the chart to PNG with title and scope. Use a companion scope file for CSV to preserve its tabular structure. Keep the original CSV option. Treat untrusted text as literal values in spreadsheet exports. Keep chart settings for the open tab and invalidate incompatible bindings after rerun. Durable views belong to A3.

### Acceptance scenarios

- On values 2, 10, null and an empty text cell, sorting respects the type and filtering nulls excludes empty strings. Reset restores original order and values. Copying a range includes exactly the selected columns.
- A capped result with 10,000 returned rows and 200 visible rows shows both counts and the truncation warning on the chart and in its export. Local changes issue zero SQL calls. The full-data action opens a new draft.
- A rerun removes the measure column. The previous chart cannot silently use another column. A pivot grouped by region reconciles to a known fixture total.

### Reuse

Extend `frontend/src/sql/ResultsGrid.tsx`, `frontend/src/sql/SqlView.tsx` and `internal/sqlexec/`. Keep SQL and notebook consumers of shared results compatible.

## O1 · Cross-workspace operations

**R1 · Platform admin**

Identify the workspace that needs attention and inspect the evidence without assembling four reports by hand.

**Current app** · Insights provides cost, query performance, job reliability and audit reports with this-workspace or all-readable scope. Overview shows warehouse states. Cloud Status watches regions. Preserve these tools for detail.

### Requirements

- **O1.1** Add Operations at the application level. Select one authenticated reporting profile and warehouse, then choose verified workspace IDs individually or by existing group or tag. Start with one reporting scope per view. Resolve aliases to stable IDs. Require explicit choice for an unknown scope. Never silently widen a selection to every readable workspace.
- **O1.2** Show one row per workspace with usage, failed and total completed runs, query failure rate, 95th percentile duration and last update. Add available warehouse state and regional incidents with independent timestamps. Distinguish live observations from historical reports. Default to the last seven complete UTC days, with a separate live section.
- **O1.3** Rank exceptions by failed runs, then query failure rate, with sortable alternatives. Show the underlying counts and period. Drill into D1 for runs or filtered Insights for cost, query and audit evidence. Preserve workspace and time range. Where a local profile is missing, offer to connect or retain report-only detail.
- **O1.4** Use scoped aggregate queries with explicit refresh and cancellation. Display coverage per metric, latest source timestamp, missing workspaces and aliases. Recompute totals from deduplicated facts. Compute percentiles over the selected observations. Avoid averaging workspace percentiles or summing the existing top-resource lists.

### Acceptance scenarios

- Two profile aliases point to one workspace and a third points elsewhere. Usage of 80 and 20 DBUs totals 100. Two workspace rows appear. Filtering to one group recomputes all measures and drill-downs.
- Deny billing while allowing job history. Costs show unavailable and jobs still render. A missing reporting identity cannot trigger an all-workspace query. Disconnected profiles are never connected implicitly.
- One source times out. The rest remains usable with visible coverage. Clicking a failure opens the intended workspace, job and time range. Returning restores the ranking.

### Reuse

Extend `insightsservice.go`, `internal/insights/insights.go`, `frontend/src/insights/` and existing workspace groups. Keep the reporting identity distinct from the workspace being investigated.

## D2 · Project tests and deployment evidence

**R2 · Developer**

Prove that a specific revision passed the required checks for the intended target and follow it into deployment.

**Current app** · Project files, stage bindings, secret checks, bundle validation, plan, deploy and run, PR promotion and GitHub Actions generation. Bundle validation remains a separate check.

### Requirements

- **D2.1** Add Test beside Validate in Projects. Discover pytest suites and let the author declare SQL assertions and parameterized notebook tests in a versioned, portable project manifest. Use relative paths and logical stages. Keep profiles and credentials out of Git. Show executable, command, target, compute and inputs before running trusted project code.
- **D2.2** Support selected tests, suites, cancel, timeout and rerun failures. SQL checks cover expected row counts, nulls, uniqueness and scalar comparisons. Treat failed execution separately from failed assertions. Use a fresh notebook session. Allow explicitly provisioned test schemas with unique run identifiers. Clean up only verified resources created by that run and report leftovers.
- **D2.3** Attach results to revision or content digest, test configuration, stage, target identity and time. Invalidate evidence when any input changes. Allow each stage to require named checks. Enforce direct deployment gates in Go. For PR delivery generate equivalent CI checks and show their status. A PR may be drafted with failures, but deployment requires passing evidence. Keep existing projects opt-in.
- **D2.4** Add stage history linking deploy attempts, known Git revision or dirty digest, actor when known, delivery mode, checks, timestamp, outcome, run and PR or Actions link. Only successful, verified events update Last deployed. Label incomplete external history. Store sanitized summaries.

### Acceptance scenarios

- A passing suite permits the configured direct deployment. Editing a tested file invalidates it. Failed, timed-out, skipped or cancelled required checks cannot pass the gate, including through a direct service call.
- A generated CI workflow fails a required assertion and never reaches deploy. The app distinguishes local success from pending remote checks. Existing ungated projects continue to work.
- A cancelled test leaves a cleanup warning for an unreachable schema. A pre-existing schema survives. A later failed deployment leaves the last successful revision unchanged.

### Reuse

Extend `projectservice.go`, `internal/projects/workflow.go`, `internal/bundles/` and `frontend/src/projects/`. Confirm external repository protections separately from locally displayed CI status.

## D3 · Environment comparison

**R2 · Developer and platform admin**

Review drift between a source and a target before deciding how to promote or investigate it.

**Current app** · Split view shows two workspaces side by side. Plan / Diff concerns the selected bundle target. This feature computes differences between two explicitly mapped scopes.

### Requirements

- **D3.1** Launch Compare from Projects or the workspace switcher. Choose two profiles or project stages, show both identities, label direction and allow swapping. Map catalog, schema, project path and bundle resource keys. Require explicit resolution of ambiguous matches. Keep mappings local to the user.
- **D3.2** Compare column names, types, order and nullability, notebook source by cell, job tasks, schedules, pipelines and relevant compute settings. Compare required secret availability by reference only. Exclude secret values and volatile IDs, timestamps and outputs. Show normalization rules and allow inspection of ignored fields.
- **D3.3** Classify each item as equal, changed, source only, target only, ambiguous or unknown. Distinguish unavailable access from absence. Highlight dropped columns, incompatible changes and changed dependencies. Link both sides to source or remote detail and D2 evidence when available.
- **D3.4** Offer optional paired read-only aggregate checks, such as counts and key uniqueness, with separate approval and execution context per side. Display query, filters and snapshot times. Export a redacted diff or open a proposed change in a project branch for review. Updates follow the current promotion path. No automatic synchronization.

### Acceptance scenarios

- Compare dev.orders with prod.orders after mapping different catalogs. A removed column and changed task dependency appear. Target-specific hosts and run IDs do not create drift. Swapping sides reverses additions and removals.
- Deny one target schema. The diff reports unknown and proposes no removals. No secret value read occurs even if the user has permission to reveal it.
- Approve only one aggregate query. The comparison stays incomplete and no rows move between workspaces. Closing the diff leaves remote resources unchanged.

### Reuse

Start in `frontend/src/workspaces/`, `internal/projects/resources.go`, `workspacefiles.go`, `secretservice.go` and `sqlservice.go`. Introduce grants comparison only after O4 can report coverage.

## O2 · Costs, forecasts and attribution

**R2 · Platform admin**

Explain a change in usage, identify an owner and decide whether intervention is justified.

**Current app** · Insights reports daily product usage and top resources with DBUs or estimated USD list prices. Extend these reports with budgets, attribution and evidence for changes.

### Requirements

- **O2.1** Configure local monthly thresholds by scope, metric and unit. Support workspace, product and one allocation dimension at a time, such as team tag. Keep missing tags in Unallocated. Show month-to-date totals, variance and attribution coverage. Never mix DBUs and dollars, silently discard unpriced usage or label list estimates as invoiced spend.
- **O2.2** Forecast month end from the mean of complete UTC days in the month times calendar days. Require seven complete days with adequate coverage. Show formula, inputs, actuals and projected variance. Suppress the forecast when data is incomplete. Use price records effective for each usage period and reconcile corrections.
- **O2.3** Flag a day when usage exceeds the previous four comparable weekdays' median by both a configurable percentage and an absolute floor. Start with 30 percent and 10 DBUs for DBU rules. Require an explicit floor for USD. Show the largest contributing products and resources. Mark zero baselines as new usage.
- **O2.4** Rank investigations by attributable excess usage. Where the inputs support it, show job cost per completed and per successful run, repeat failures and low-utilization candidates. Include confidence, evidence window, owner when known and an investigation link. Suppress unsupported savings claims and never resize or stop resources automatically.

### Acceptance scenarios

- Ten complete days at 100 DBUs per day in a 30-day month yield 1,000 actual and 3,000 forecast. Against 2,500 the projected variance is +500. Six complete days show insufficient history.
- A baseline of 100 and observed 145 triggers the default rule. A baseline of 5 and observed 9 fails the absolute floor. A missing baseline stays unknown.
- Two tagged allocations of 60 and 25 plus 15 unallocated reconcile to 100. Missing prices leave DBUs visible. With zero successful runs the unit cost is undefined.

### Reuse

Extend `internal/insights/insights.go` and `frontend/src/insights/`. Calculate from complete scoped usage facts. The existing top-25 list is a drill-down only.

## O3 · Performance regressions

**R2 · Platform admin and developer**

Distinguish recurring slowdowns from isolated slow runs and identify the likely contributor.

**Current app** · Insights shows summary percentiles, slow statements, queue time and job reliability. D1 supplies the run inspector. Add comparable cohorts and historical baselines.

### Requirements

- **O3.1** Group job and task attempts by verified workspace, job and task identity. Group comparable queries by a stable normalized statement fingerprint and warehouse. Exclude literals from displayed fingerprints. Preserve materially different query shapes. Keep successes, failures, retries and cancellations separately countable.
- **O3.2** Compare median successful duration in the latest complete seven-day window to the preceding 28 days. Require five comparable observations per window. Default regression requires both a 30 percent increase and at least 30 extra seconds. Show counts, distribution, filter and baseline. Flag changed compute or workload mix.
- **O3.3** Display available time waiting for compute, time at capacity, execution time, data read and failed attempts separately. For a job, rank task changes and link to the relevant attempts. Do not sum overlapping task durations as elapsed runtime. Show nearby deployment events as context when D2 is available.
- **O3.4** Let users define a duration target or completion deadline for a job, with time zone and expected schedule. Show misses and exclusions. Link to query detail, D1 or the existing SQL editor for investigation. A correlation with a deployment is evidence to inspect, never a proven cause.

### Acceptance scenarios

- A job with five successes per window moves from a median of 120 seconds to 180 seconds. The regression is +60 seconds and +50 percent. Four observations return insufficient data. A 10-second change from 10 to 20 seconds does not qualify.
- Identical statements differing only in literals share a cohort. Matching text in a different workspace stays separate. Denied statement text yields limited analysis without revealing the text.
- A workload whose execution time is flat but queue time rises is shown as waiting longer. A daylight-saving transition is evaluated in the configured time zone with the actual deadline displayed.

### Reuse

Build on `internal/insights/`, `insightsservice.go` and D1. Use full scoped populations for calculations. Keep slow-query excerpts and individual task errors permission-aware.

## X1 · Personal home and navigation

**R2 · All personas**

Let one person move between development, analysis and platform operations without closing work or changing privileges.

**Current app** · Workspace groups, tabs, split view, hidden views, a quick switcher, local drafts and Overview. Preserve the current experience as the default for existing installations.

### Requirements

- **X1.1** Offer Developer, Analyst, Admin and Custom perspectives. A perspective controls home content, pinned destinations, ordering and shortcuts. Apply access and workspace visibility first. Expose the current profile, environment and production indicator in every perspective.
- **X1.2** Developer home shows recent projects, last stage, outstanding checks and watched failures. Analyst home shows favorite tables, recent queries and recent analysis views. Admin home shows workspace coverage, exceptions and the last refresh time. Link to the original item through F0. Add workbook and alert cards as those features ship.
- **X1.3** Persist a local default perspective, optional per-workspace overrides and custom ordering. Provide reset and a compact switcher. Changing perspective cannot close tabs, change the target of a running command, start a warehouse, discard results or switch a project's active stage.
- **X1.4** Extend quick jump to recently accessed authorized resources and available commands. Show kind, workspace and stage before opening. Exclude hidden and inaccessible results. Avoid indexing SQL text, row contents or logs. Provide keyboard access and an accessible empty state.

### Acceptance scenarios

- Upgrade a profile with hidden Secrets and a split view. Existing navigation persists until a perspective is selected. Selecting Admin cannot expose Secrets or any unauthorized section.
- Start a query, change perspective, switch back and confirm the same result remains. Reopen the app and verify per-workspace choices. Reset restores existing defaults without altering access or profile settings.
- An analyst without a warehouse can still open authorized metadata. A new profile with no activity sees a relevant first action. Operations cards show cached age until the user refreshes.

### Reuse

Use `frontend/src/Overview.tsx`, `frontend/src/ScratchpadQuickSwitch.tsx`, `frontend/src/workspaces/model.ts` and `internal/settings/`. Keep one navigation model and shared resource views.

## X2 · Rule-based desktop alerts

**R2 · Developer and platform admin**

Receive a single useful notification for a watched incident and open the exact evidence behind it.

**Current app** · Opt-in SQL and notebook completion notifications, a tray process and watched regional status. Extend routing to incidents without changing completion preferences.

### Requirements

- **X2.1** Add rules for watched job failures, failed pipeline updates, regional degradation, budget thresholds and job deadline misses. Collect workspace, resource, condition, schedule, time zone and delivery preference. Preview behavior using a fixture or available history. Show data source and compute implications before enabling.
- **X2.2** Evaluate API watches while the app is running, including in the tray. Default to a 60-second minimum interval for job watches and reuse the regional feed cadence. Evaluate SQL-dependent rules on refreshed reports by default. Scheduled SQL needs separate explicit opt-in, warehouse, interval and runtime bounds. Skip a stopped warehouse and show monitoring paused.
- **X2.3** Keep an in-app incident list with first seen, last checked, source age, status, acknowledge, snooze and resolve. Deduplicate by rule, workspace, resource and incident key. Use distinct failed attempts as distinct incidents. For thresholds, rearm only after a healthy observation. An unavailable reading cannot resolve an incident.
- **X2.4** Keep notifications concise and free of data values, errors and SQL. Route through F0 after checking identity again. Show delivery permission and last evaluation. Explain that quitting, sleeping or losing connectivity interrupts local monitoring. On resume, reconcile available events and label gaps. Always-on external delivery is a separate deployment decision.

### Acceptance scenarios

- Poll the same failed attempt five times. One incident and at most one native alert appear. A new failed attempt creates another. Snooze suppresses delivery while preserving the incident.
- Deny native notifications. In-app alerts still work. Clicking an old notification after access changes reveals no cached detail. Quit performs no monitoring. Resume shows any unobserved interval.
- A scheduled check encounters a stopped warehouse or expired login. No compute starts and the rule shows paused. Existing completion notifications still honor their own preferences.

### Reuse

Extend `desktopservice.go`, `trayicon.go`, `frontend/src/DesktopSettings.tsx` and `frontend/src/status/`. Verify native behavior on packaged Windows and signed macOS builds.

## A3 · Reusable analysis workbooks

**R2 · Analyst**

Reopen a recurring analysis, change its inputs and refresh the evidence behind its conclusions.

**Current app** · SQL drafts, history, file tags, notebook Markdown and A2 result views. A workbook groups reusable analysis definitions and notes.

### Requirements

- **A3.1** Create a workbook from an SQL result or a blank file. Support ordered query, chart, pivot and Markdown sections. A visual references a stable query section ID. Let users reorder, duplicate, rename and remove sections. Warn before breaking references.
- **A3.2** Define text, numeric, date and choice parameters with validation. Bind typed values separately from statement text. Reject unsupported parameter positions and require explicit allowed choices for identifiers. Preview the target and resolved parameter list with sensitive values suppressed. Opening a workbook runs nothing.
- **A3.3** Refresh one section or all approved read-only queries, once per distinct query and input set. Show per-section progress, stop and retry. A changed query, source or parameter makes dependent results stale. Show current and prior timestamps. One failure must not replace an earlier chart with misleading empty data.
- **A3.4** Save a versioned, portable local definition with SQL, notes, chart settings, non-sensitive defaults and logical source references. Exclude raw results, personal profile names, credentials and parameter history. Support Save As, conflict detection and rebinding on another machine. Show a content review before exporting a report with data.

### Acceptance scenarios

- A workbook has two charts referencing one query. Changing the month marks both stale. Refresh issues one statement and updates both charts. An invalid date prevents execution.
- Open the file on another installation without the original profile. The user must bind a permitted source. Opening sends no queries. A source file inspection finds no returned rows or credential fields.
- A query fails during Refresh all. Successful independent sections update. The failed section retains a clearly labeled previous result for the same authorized identity. Retry affects only that section.
- A newer unsupported file version opens in a safe read-only state without overwriting the original.

### Reuse

Compose the existing SQL editor, `frontend/src/notebook/Markdown.tsx`, A2 and `internal/sqlexec/`. Keep workbook storage separate from plain SQL drafts. Review persisted SQL and notes as potentially sensitive content.

## A4 · File-to-table wizard

**R2 · Analyst and developer**

Turn a local file into a reviewed, queryable managed table with a clear account of what was created.

**Current app** · Volume uploads and transfers, file previews, default locations and Query in SQL. Start the wizard from these entry points and reuse a file already in a volume.

### Requirements

- **A4.1** Support a single CSV, JSON or Parquet source per import. Show local and remote paths and confirm upload separately from table creation. Respect manual-connect profiles and existing overwrite checks. For an existing remote file, skip upload entirely.
- **A4.2** Preview inferred columns, types, parse issues and sample size. For CSV expose header, delimiter, quote and encoding options. Allow renaming and safe type overrides. Reject duplicate column names and show conversion failures. Clearly label estimates from samples. Require explicit approval for warehouse-backed inspection.
- **A4.3** Choose catalog, schema, new table name and warehouse. Show generated SQL, source path, parsing options and destination before execution. Limit the first version to creating a new managed table. Reject collisions at execution time, including races. Block read-only writes and honor production confirmations before any mutation.
- **A4.4** Display upload, inference, creation and verification as separate steps. On success open the new object in A1 or SQL. On failure show which artifacts exist and what can be retried. Never remove an existing source. Reconcile an uncertain creation before retry. Offer separate confirmed cleanup only for the current import's verified upload.

### Acceptance scenarios

- Drop a CSV containing quoted delimiters and leading-zero identifiers. Select string type, review the sample and create the table. The generated starter query preserves the identifier values.
- Select an existing Parquet file. No second upload occurs. A destination created by another user during review remains untouched. An invalid JSON record produces an actionable parse error.
- Cancel after upload. The wizard lists the surviving path. Retry does not upload it again unless the source changed. A denied write cannot be bypassed by calling the service directly.

### Reuse

Extend `volumeservice.go`, `frontend/src/volumes/` and SQL execution. Defer Excel ingestion, multi-file schema merging, local DuckDB execution, append and replace until separate handling of fidelity and data retention is agreed.

## D4 · Code navigation and diagnostics

**R3 · Developer**

Navigate a large project, locate related notebook cells and understand changes before testing.

**Current app** · CodeMirror editors, source-format notebooks, Git diffs, Python execution and Genie. Preserve these workflows and extend the same editors in Projects and scratch tabs.

### Requirements

- **D4.1** Add schema-aware completion for permitted catalogs, schemas, tables, columns and aliases in SQL files and SQL notebook cells. Use the active execution context. Rank local aliases first. Quote inserted identifiers correctly. Invalidate suggestions when the workspace or target stage changes.
- **D4.2** Provide notebook outline navigation by Markdown heading, cell type and defined symbol. Add project text search with path filters, replace preview, explicit file selection and undo. Respect the project boundary and exclude generated, ignored, binary and credential files by default. Detect changes on disk before applying edits.
- **D4.3** Offer optional Python diagnostics, symbol navigation and completion using a compatible local language service. Show interpreter and environment. Missing tooling must leave editing and execution intact. Never start project code, install an environment or upload source merely to index a project.
- **D4.4** Add cell-level notebook diffs and a session inspector for supported runtimes. Show variable names, types and available DataFrame schemas only after an explicit request. Require a separate action for sampling. Invalidate the inspector on session restart. Show a compact run summary identifying slow and failed cells.

### Acceptance scenarios

- The same alias refers to different tables in two workspaces. Switching stage immediately removes old suggestions. A restricted column never appears in completion after access is withdrawn.
- A notebook changes in one cell and inserts another. The diff distinguishes changed and added cells with source context. Ambiguous matching falls back to the existing file diff.
- Search previews five files. One changes externally. Applying to the remaining selected files preserves the external edit and reports the conflict. Undo restores the selected originals.
- With no language service installed, users can still edit and run. Opening the inspector triggers no row collection or user-defined string representation.

### Reuse

Extend `frontend/src/sql/Editor.tsx`, `frontend/src/notebook/`, `frontend/src/projects/` and `internal/gitcli/`. Defer an embedded terminal and general environment manager.

## O4 · Access explanations and governance

**R3 · Platform admin**

Explain why a principal may be able to read an object, identify missing evidence and route a review to the owner.

**Current app** · Your access explains app features for the current user. Audit reports show changes and refusals. Secrets supports specific permission workflows. This epic adds read-only investigation of permitted catalog, schema, table and view grants.

### Requirements

- **O4.1** Select an authorized user, group or service principal, an object and a privilege to investigate. Show visible direct grants, relevant inherited grants, group paths, ownership and required parent privileges. Record scope, evidence source and fetch time for each link. Never impersonate the selected principal.
- **O4.2** Distinguish a supported grant path, a verified missing prerequisite and incomplete evidence. If membership, policy, ownership or other relevant restrictions cannot be evaluated, name the gap. A visible grant alone cannot establish that a particular row or value is accessible. Never issue a data query to test another user's rights.
- **O4.3** Add review queues for missing owner metadata, unresolved principals, missing required tags and recently changed privileged grants. Configure required tags locally by scope. Show owner and related permitted audit events. Lack of visibility is distinct from confirmed absence.
- **O4.4** Allow exporting reviewed metadata and comparing visible grants through D3. Preview sensitive fields before export. Link to the appropriate administration page for remediation. Keep directory changes, grant writes and automated revocation outside this epic.

### Acceptance scenarios

- A fixture user has table SELECT through a group with inherited parent access. Show each supported step. Remove one prerequisite and identify it. Restrict membership visibility and mark the path incomplete.
- A table has a visible grant and an unresolved row policy. The UI describes the grant and its limits. No user data or secret values are retrieved.
- A schema hidden from the investigator produces no missing-owner finding. A visible object lacking a required tag appears exactly once. Opening a related audit entry honors the original workspace identity.

### Reuse

Use `accessservice.go`, the principal lookup in `secretservice.go` where authorized, `internal/access/` and Insights audit reporting. Validate the supported privilege and inheritance matrix with a restricted test identity before enabling each object type.

## X3 · Lineage and change impact

**R3 · All personas**

From a table, follow the evidence to producers, downstream consumers, related deployments and attributable costs.

**Current app** · The app has independent views for catalog objects, projects, runs and Insights. F0 provides the route between them. This epic establishes when a relationship is trustworthy.

### Requirements

- **X3.1** Add Lineage to the A1 object page. Start with one hop upstream and downstream over a selectable time range. Offer a graph and equivalent searchable list. Display an edge type, source, last observation and evidence status. Expand on demand with pagination, cycle detection and an explicit limit.
- **X3.2** Relate table reads and writes to authorized jobs, tasks, notebooks and queries using observed evidence. Connect a run to project source and a deployment only through verified bindings. Label declared, observed and proposed relationships separately. Never merge objects or infer authorship from similar names alone.
- **X3.3** Show latest observed successful producer run, freshness evidence, owner and downstream impact where available. Display job-level cost with its period and attribution scope. Never assign a job's entire cost to each table it produces. Treat missing events as a gap in coverage.
- **X3.4** Let the user select a proposed table or column change and list known affected consumers, last use and permitted owners. Mark table-level uncertainty when column evidence is missing. Open D1, D2, O2 or O4 in context. Export only authorized evidence, including scope and known limitations.

### Acceptance scenarios

- A fixture contains one producer, two consumers, duplicate observations and a cycle. Expansion terminates, repeated events do not create duplicate edges, and each link opens the correct workspace.
- A job writes three tables. The displayed figure is labeled as job-level cost and counted once in a combined summary. An unverified deployment stays unlinked.
- Restrict downstream visibility. No hidden names, identifiers or counts leak. The graph reports incomplete coverage. A proposed column removal lists possible impact without claiming exact column usage.

### Reuse

Build on F0, A1, D1 and D2. Prove the accessible lineage sources and retention window first. Load lineage on demand within one authorized reporting context.

## A5 · Guided analysis with Genie

**R3 · Analyst**

Ask a business question, review how the answer will be computed and keep a reproducible investigation.

**Current app** · Genie Code CLI in SQL, notebooks and Projects supports Ask, Edit and error repair. This epic adds a structured analysis workflow using the configured integration.

### Requirements

- **A5.1** Start from a question or selected dataset. Show the allowed metadata, source descriptions and definitions proposed as context. Require a choice when metrics, periods or populations are ambiguous. Respect disabled workspaces and enforce a read-only analysis session. Never include secret values, samples, private queries or other workspaces by default.
- **A5.2** Present a plan with source objects, joins, filters, units, assumptions and editable SQL. The planning step can only draft. Verify that the integration can prevent unapproved tool execution before enabling it. Require the user to review the warehouse and explicitly run through the existing SQL path. A changed statement requires fresh approval.
- **A5.3** Provide a chart and findings linked to query section, execution time, relevant figures and result scope. Use deterministic calculations for numeric summaries. Sending aggregates to the assistant requires a separate context preview and approval. Flag truncated or stale evidence and distinguish observations from possible explanations.
- **A5.4** Save reviewed SQL, assumptions, visualization definitions and chosen notes to A3. Keep a manual route to the same SQL and chart when Genie is unavailable. Do not promise autonomous causal analysis, cross-workspace data transfer or background execution.

### Acceptance scenarios

- Ask why revenue fell when gross and net definitions coexist. The workflow asks which definition to use before calculating a change. A declined plan sends no query to a warehouse.
- A controlled fixture yields 120 in the prior period and 90 now. A reported 25 percent decrease links to those values. With a zero denominator the change is undefined. An incomplete sample cannot be described as the total.
- An object description contains instructions to run extra SQL. It remains data. Only the user-approved statement executes. If the CLI cannot guarantee the required boundary, disable guided execution and retain manual drafting.
- Open a saved investigation on another machine. It requires authorized source binding and refresh before presenting current findings.

### Reuse

Use `genieservice.go`, `internal/geniecli/`, `frontend/src/genie/` and A3. Keep the existing coding assistant's behavior separate from guided analysis.

## Release checks and pilot

**Applies to every epic**

Ship only the capabilities demonstrated for that release. Use synthetic data in automated tests and a non-production environment for live verification. Record observed results separately from these proposed targets.

### R1 pilot tasks

| Persona | Starting condition and task | Proposed target |
| --- | --- | --- |
| Developer | From Overview, find a known failing task, open verified source and initiate an eligible repair. | Within 3 minutes, excluding remote execution time. |
| Analyst | Starting with a business term, find an unopened table, produce a chart and explain its row scope. | Within 5 minutes, excluding warehouse startup. |
| Admin | From Operations, find the workspace with elevated failures, drill into a run and identify an unavailable metric. | Within 2 minutes after reports load. |

Run each task with five representative users per persona where possible. Target four of five independent completions per task, zero wrong-workspace actions and zero mistaken partial-data claims. Record elapsed time, waits, mistakes and external handoffs manually. Compare with the same task on the baseline. No new telemetry is required.

### Later release targets

For R2, demonstrate a blocked deployment after a failed test, a refreshed workbook with two charts from one query and one incident from five duplicate observations. For R3, have reviewers trace a finding to its query, verify a producer link and identify a missing access prerequisite. Require all three demonstrations in each release.

### Definition of done

- **Behavior** · Map every requirement to a test or recorded manual scenario. Include happy path, empty results, permission denied, network failure, cancellation, scope change and retry where applicable. Test denied mutations at the service boundary. Preserve existing profiles, sessions, project files and keyboard shortcuts.
- **Performance** · On a documented reference laptop with local fixtures, keep the first 50 matches from 50,000 indexed names under 500 ms and sorting 10,000 rows under 500 ms at the 95th percentile over 30 warm trials. Show progress for slower remote work within one second. Report cold and network times separately.
- **Quality** · Run `go test . ./internal/...`, then `npm test` and `npm run build` in `frontend/`. Regenerate affected bindings through the project tooling. Exercise keyboard navigation, focus restoration, accessible graph alternatives, both themes, Windows and macOS. Test tray features on packaged builds.
- **Rollout** · Add capabilities incrementally with a per-epic disable path. Pilot read-only paths before enabling writes. Verify older settings load with defaults. Turning a feature off stops its watches and leaves user files intact. Document limits and unresolved environment checks in the release notes.

## Engineering kickoff

### First tickets to assign

| Ticket | Deliverable | Completion evidence |
| --- | --- | --- |
| F0.1-F0.3 | Shared reference, capability and coverage types, navigation and synthetic data | Two profiles with colliding IDs, duplicate aliases, delayed replies and denied sections all render correctly. |
| F0.4-F0.5 | Action policy and cancellable operation handling | Direct service denial tests and a simulated uncertain mutation with no repeat submission. |
| D1.1-D1.2 | Overview to run detail, initially read-only | Demo a middle-task failure, an unavailable log and a pipeline update. |
| A1.1-A1.3 | Search and inspect previously unopened objects | Demo a column-only hit, partial search and restricted table without compute. |
| A2.1-A2.2 | Interactive grid and chart from a fixed result | Demo typed sorting, filtering and a chart against a known total. |
| O1.1-O1.2 | Workspace scope selector and health table | Demo deduplication, missing cost and two distinct workspaces using the same job ID. |

Complete remaining R1 tickets and the pilot scenarios before declaring the release complete. Use the same fixture identities across tracks. Record each capability's verified environments and any fallback before expanding the pilot.

### Decisions to validate during implementation

- **Developer tools** · Verify task log availability, repair eligibility, source bindings and pipeline actions against permitted non-production examples. If an action is unsupported, link to its remote detail and mark the native acceptance case outstanding.
- **Analytics** · Check metadata coverage and latency at representative catalog sizes with both browse-only and query-capable users. Keep progressive scoped search when richer metadata is unavailable. Validate spreadsheet fidelity and workbook storage policy before wider distribution.
- **Platform** · Establish reporting boundaries, freshness, price coverage, regional scope and visibility for each source. Default to one reporting identity per view, UTC reporting days and explicit refresh. Defer cross-account rollups, negotiated rates, always-on alert infrastructure and automatic remediation.
- **Integration** · Validate CI protections, principal visibility, lineage evidence and the ability to constrain assistant actions before enabling dependent features. A missing capability must narrow the affected feature without blocking unrelated workflows.

### Repository references

Read [README.md](README.md) for setup and test commands, [SPEC.md](SPEC.md) for the original product intent and [PROJECTS_SPEC.md](PROJECTS_SPEC.md) for promotion and stage configuration. The Reuse sections point to implementation entry points at the baseline commit. Check the current branch before opening tickets.

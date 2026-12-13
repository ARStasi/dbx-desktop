# dbx-desktop

A desktop companion for Databricks. `dbx-desktop` is a working codename. The agreed design is in [SPEC.md](SPEC.md).

Built with [Wails v3](https://v3.wails.io/): a Go backend using the official Databricks Go SDK, and a React and TypeScript frontend rendered in the OS webview.

See the [desktop PRD implementation and pilot notes](PRD_IMPLEMENTATION.md) for the new workflows, release limitations and verification checklist. [Project checks](PROJECT_CHECKS.md) explains how to configure deployment gates.

## Download

Get the latest installers from [GitHub Releases](https://github.com/ARStasi/dbx-desktop/releases/latest):

| Platform | Installer |
|---|---|
| **macOS** (Universal: Apple Silicon & Intel) | [dbx-desktop.dmg](https://github.com/ARStasi/dbx-desktop/releases/latest/download/dbx-desktop.dmg) |
| **Windows** (x64) | [dbx-desktop-amd64-installer.exe](https://github.com/ARStasi/dbx-desktop/releases/latest/download/dbx-desktop-amd64-installer.exe) |
| **Windows** (ARM64) | [dbx-desktop-arm64-installer.exe](https://github.com/ARStasi/dbx-desktop/releases/latest/download/dbx-desktop-arm64-installer.exe) |

## Status

Pillar 1, the workspace hub, is built:

- Profile manager over `~/.databrickscfg`: add, remove, set the CLI default
- Browser OAuth sign-in through the Databricks CLI, or a personal access token
- Workspace switcher with per-workspace color, nickname and production flag
- Overview for the active workspace: failed runs in the past 24 hours and SQL warehouse states

Cloud status is available from the sidebar, including before adding a workspace:

- Choose AWS, Azure or GCP and watch one or more regions across providers
- The sidebar indicator summarizes only watched regions: green for operational, amber for maintenance or degradation, red for disruptions or security events, and gray when status is unavailable or outdated
- Inspect each region's services, active incidents and scheduled maintenance, or open the official Databricks status page
- Choices persist in app settings. Public status feeds refresh every five minutes without workspace credentials. Failed checks keep the last details visible but mark them unavailable

Desktop settings are available from the sidebar and tray menu:

- **Keep running in system tray when closed** is on by default. Closing the window hides it, preserving running queries, notebook run chains, results and Python sessions. Open it again from the Windows system tray or macOS menu bar. Choose **Quit dbx-desktop** in that menu to exit and end notebook sessions. Turn the setting off to make closing the window quit
- Enable **Notify when queries and notebook runs finish** to request system notification permission. Notifications report success or failure while the app is in the background; cancelled runs stay silent. Run all and Run from here send one notification when the chain ends, rather than one per cell
- Clicking a completion notification opens the original workspace and tab. Opened SQL and notebook views retain results when switching workspaces. Notification text contains the profile and filename, without SQL, results or error details
- **Send test notification** checks delivery even while the app is focused. System notification and Focus settings still apply. macOS notifications require a packaged, signed app; an unavailable notification service does not prevent using the rest of the app

Desktop validation: an isolated macOS app with a simulated Databricks API kept a query running after closing the window, restored its result, retained it across workspace switches, and exited on close when the tray setting was off. Notification permission was rejected for the temporary ad-hoc-signed bundle; actual delivery and clicking a system notification still need a signed-build check. Notification routing, focus suppression, cancellation and permission failures have automated coverage. The Windows build compiles, but tray behavior and notification delivery have not been checked on Windows.

Pillar 2, the SQL scratchpad, is built:

- Query tabs backed by plain `.sql` files, saved automatically, in `Documents/dbx-desktop/<profile>/` by default
- Open any `.sql` file from disk, or drop one on the window
- The Scratch panel lists those local drafts and the Workspace panel lists files in Databricks; each opens with a banner saying where its files live, and workspace tabs carry a cloud icon
- Delete scratch files one at a time or several at once (Cmd/Ctrl-click, Shift-click, Cmd/Ctrl+A, then Delete). They go to the Trash on macOS and Linux, and their tabs close
- Save a query you want to keep to the Databricks workspace as a `.sql` file (Cmd/Ctrl+S). The scratch copy is removed, and the tab now edits the workspace file. Edits autosave to a local copy, and Cmd/Ctrl+S uploads them, after checking that nobody changed the file in Databricks in the meantime
- Workspace browser with recently used workspace files, to open hosted `.sql` files
- Cmd/Ctrl+Enter runs the selection, or the statement under the cursor
- Shift+Alt+F (or the Format button) formats the selection, or the whole query, for Databricks SQL; long lines wrap
- Results grid capped at 10,000 rows, with CSV export
- Unity Catalog browser, one catalog at a time, with a filter, insert buttons, and a per-workspace choice of which catalogs to show
- Warehouse picker with start and stop
- Per-workspace history of the last 200 statements
- Confirmation before destructive statements, and before any data-changing statement on a production workspace

Notebooks, for Python on all-purpose (data engineering) clusters or serverless compute, are built:

- Notebooks are Python files in Databricks source format (`# COMMAND ----------` between cells), so they round-trip with workspace notebooks and Git folders
- Scratch notebooks live in `Documents/dbx-desktop/<profile>/notebooks/`; open any `.py` from disk or drop one on the window
- The Workspace panel lists Python notebooks in Databricks. Open one, edit it, and save it back with Cmd/Ctrl+S, with the same change-conflict check as SQL files. Cell outputs are not saved
- Python, SQL (`%sql`) and Markdown (`%md`) cells. SQL cells run through `spark.sql` in the notebook's Python session, so they see temporary views made in Python. Other magics (`%sh`, `%run`, `%fs`, Scala, R, and `%pip` on clusters) are refused with an explanation
- The Compute picker offers Serverless and the workspace's all-purpose clusters. Each open notebook gets its own Python session, so variables carry from cell to cell. Closing the notebook, End session, switching compute, or quitting the app ends it
- On a cluster, cells run on the cluster through the Command Execution API. Running a cell on a terminated or starting cluster starts it automatically and waits for it to be ready, showing live progress under the cell
- On serverless, cells run in a managed local Python process with Databricks Connect: Spark and SQL run on serverless compute, and other Python (pandas, loops, prints) runs on this computer. Databricks has no public API for a remote Python session on serverless. On the first serverless run, the app prepares the runtime automatically under `python/` next to `settings.json` using `uv` (or a compatible Python 3.12 installation), with no manual environment selection or setup step. `%pip install` cells install into that runtime
- Cmd/Ctrl+Enter runs a cell, Shift+Enter runs it and moves on, Run all stops at the first error, and Stop cancels the running cell on the cluster
- Outputs: printed text, tables from `display()` (up to 10,000 rows), plots, and errors with the traceback
- The cluster picker lists all-purpose clusters (not job or pipeline clusters) with state, runtime and access mode, and can start a terminated one
- On a production workspace, the first run of a notebook on a cluster asks first; data-changing `%sql` cells ask as in the SQL scratchpad
- If the cluster restarts, the next run says the session was lost and starts a new one, rather than running against missing variables

Serverless notebooks were tested end to end against the development workspace. Cluster notebooks were not: cells have only been tested against a simulated API, because the development workspace has no classic clusters. Before relying on it, check on a real cluster that `display()` returns tables, that plots come back, and how standard (shared) access mode behaves. See [notebook execution research](.wayfinder/research/notebook-execution.md).

Genie Code CLI integration is built into both the SQL scratchpad and Notebooks:

- Toggle the resizable **Genie** assistant drawer from the SQL or Notebook toolbar, or press `Cmd/Ctrl+I`
- Runs the local [Genie Code CLI](https://github.com/databricks/genie-code-cli) (`genie exec --json` and `genie exec resume --json`) bound to the active workspace's `~/.databrickscfg` profile, with live streaming of tool calls, file edits, and responses
- Two modes: **Edit** (`workspace-write`, default on non-production workspaces) lets Genie directly update the open `.sql` or `.py` file and live-reloads the editor or notebook cells with a one-click **Undo** bar; **Ask** (`read-only`, default on production workspaces) keeps files untouched and offers one-click **Insert**, **Replace**, **Add cell**, **Replace cell**, **Replace notebook**, and **New tab** buttons on every code block
- Failed SQL runs and failed notebook cells include a **Fix with Genie** button that attaches the query/cell and traceback automatically
- Detects `genie` and checks the Databricks CLI (`>= 1.0.0`) prerequisite, showing OS-specific install commands and a `genie doctor` health check if missing or misconfigured

Access-aware features are built:

- Each workspace is checked for what the signed-in user can actually do: who they are and their groups, whether Unity Catalog is enabled, how many SQL warehouses they can see, and which system tables they can query. The check uses metadata only (no warehouse is started), is reused for 15 minutes, and reruns after signing in again or from **Check again**
- Features the user cannot use are hidden rather than shown disabled: the SQL tab needs a visible warehouse, Volumes needs Unity Catalog, and each Insights section needs its system tables. If a check fails for a transient reason, core features stay visible
- The Overview's **Your access** card lists every feature, why any is hidden, and (under Details) the result for each system table, so a missing tab is never a mystery
- A table the user can see only with BROWSE counts as unreadable. If a report is still refused at query time, the app hides what depends on that table without a recheck

Insights, built on Unity Catalog system tables, is built:

- **Cost** (`system.billing.usage`): daily usage stacked by product, the period total and daily average, and the top jobs, warehouses, pipelines, apps and notebooks. With `system.billing.list_prices` it shows list-price USD estimates; without it, DBUs
- **Query performance** (`system.query.history`): statement count, failures, median and 95th-percentile duration, the slowest statements (with time queued for compute) and recent failures
- **Job reliability** (`system.lakeflow.job_run_timeline`): runs, failures, failure rate, average and longest duration, and the last failure code per job. Job names come from `system.lakeflow.jobs` when readable
- **Audit** (`system.access.audit`): permission, ACL and group changes, and requests refused with 401 or 403
- Filters for 7, 30 or 90 days, this workspace or every workspace the user can read, and only their own activity. Reports run on a chosen warehouse, are cached until **Refresh**, and export to CSV
- **Open in SQL** puts any report's statement, or a statement from the query lists, into a new scratchpad file to change and keep

The Insights SQL was run against the development workspace's system tables. Restricted access was tested with unit tests only, because the development account is a workspace admin.

Projects, Databricks Asset Bundles (DABs), Git, and Enterprise Stage-Gated Promotion are built (see [PROJECTS_SPEC.md](PROJECTS_SPEC.md)):

- **Local Projects IDE (`Projects & Deploy`):** Author and run project **Notebooks**, **SQL files**, **Lakeflow Jobs**, and **Lakeflow Declarative Pipelines** locally while backed by any target Databricks workspace (reusing SQL warehouses, serverless Databricks Connect, clusters, and Genie Code CLI)
- **Graduate from Scratchpad:** Click **To Project** in any SQL scratchpad or Notebook to promote a draft directly into a new or existing DABs project (optionally generating a linked Lakeflow Job and GitHub Actions workflow)
- **Configurable Promotion Pipelines:** Define custom ordered stages (e.g., `Dev → Test → Prod` or `Sandbox → Dev → UAT → Prod`) in `.dbx-desktop/pipeline.json` and sync targets/variables with `databricks.yml`. Local `~/.databrickscfg` profile bindings live per-user in `settings.json` (auto-matched by workspace host URL) so personal profile names are never committed to Git
- **Mixed Delivery & Enterprise Stage Gates:** Each stage selects `direct` (`databricks bundle deploy`), `guarded-direct` (plan diff preview + confirmation guardrails), or `pr-gated` (blocks direct deploy at the Go service boundary, runs validation + optional read-only plan, pushes a branch, and opens a GitHub / GitHub Enterprise Pull Request with the bundle plan summary attached)
- **Visual Lakeflow Authoring & Streaming DABs Console:** Visual form + DAG preview + YAML toggle for Lakeflow Jobs and Lakeflow Pipelines (`resources/*.yml`), with live streaming output for `validate`, `plan`, `deploy`, and `bundle run`
- **Built-In Git & GitHub Enterprise / Actions:** Branch management, staged/unstaged diff viewer, commit/push/pull, optional Databricks Git Folder sync, GitHub Actions workflow generator (supporting OIDC or Service Principal secrets, custom runner labels, and GitHub Environment approval gates), plus live PR and Actions run/approval status via `gh` CLI (with browser compare fallback)

Pillars 3 and 4 (file drop table creation wizard, dedicated jobs monitor) remain future work.

## Requirements

- Go 1.26 or later
- Node.js and npm
- The Wails CLI: `go install github.com/wailsapp/wails/v3/cmd/wails3@v3.1.0`
- The Databricks CLI, for browser sign-in
- NSIS (`makensis`), to build Windows installers (`brew install makensis` on macOS, `choco install nsis` on Windows)

## Commands

```bash
wails3 dev                  # run with live reload
wails3 build                # production build into bin/
wails3 task package:mac     # universal macOS .app and .dmg in bin/
wails3 task package:windows # Windows amd64 and arm64 NSIS installers in bin/
wails3 task package:all     # build both macOS and Windows installers
go test . ./internal/...
(cd frontend && npm test)
```

For per-user Windows installers that do not require administrator rights (installing under `%LOCALAPPDATA%\Programs`), pass `INSTALL_SCOPE=user`:

```bash
wails3 task package:windows INSTALL_SCOPE=user
```

Pushing a version tag matching `v*` (or running the workflow manually) triggers [`.github/workflows/release.yml`](.github/workflows/release.yml), which builds the universal macOS `.dmg` and Windows `amd64`/`arm64` installers and attaches them to a GitHub Release. Local builds are ad-hoc signed on macOS and unsigned on Windows; use `wails3 task darwin:sign:notarize` and `wails3 task windows:sign:installer` when distributing with signing certificates.

To try the UI in a browser without a native window, build server mode and run it against a throwaway config:

```bash
wails3 task build:server DEV=true
DATABRICKS_CONFIG_FILE=/tmp/test.databrickscfg DBX_DESKTOP_CONFIG_DIR=/tmp/dbx-desktop WAILS_SERVER_PORT=18099 ./bin/dbx-desktop-server
```

## Layout

| Path | What it holds |
|---|---|
| `main.go` | App entry point and window setup |
| `desktopservice.go`, `trayicon.go` | Tray menu, close behavior, desktop preferences and native completion notifications |
| `workspaceservice.go` | The service the frontend calls: profiles, sign-in, overview |
| `cloudstatusservice.go`, `internal/cloudstatus` | Public Databricks status feeds, regional health and watched regions |
| `internal/dbcfg` | Reads and writes `~/.databrickscfg`, with a `.bak` backup on every write |
| `internal/dbcli` | Finds the Databricks CLI and runs its browser login |
| `internal/settings` | App-only metadata (color, nickname, production flag, default volume), scratchpad state, and catalog browser choices |
| `accessservice.go`, `internal/access` | What the signed-in user can use in each workspace, and which features to show |
| `insightsservice.go`, `internal/insights` | The Insights reports and their SQL over system tables |
| `sqlservice.go` | The service behind the SQL scratchpad |
| `clients.go` | Per-profile Databricks API clients shared by the services |
| `internal/sqlexec` | Runs one statement through the Statement Execution API |
| `internal/queries` | Query files and run history |
| `workspacefiles.go` | Saving, opening and browsing `.sql` files in the workspace |
| `internal/wsfiles` | Local copies of workspace files and notebooks and what they were last synced to |
| `notebookservice.go` | The service behind notebooks: files, clusters, running cells, workspace notebooks |
| `internal/nbexec` | Runs Python on a cluster through the Command Execution API and keeps one session per notebook |
| `serverless.go`, `internal/pykernel` | Serverless notebooks: the local Python environments and one Databricks Connect process per notebook |
| `genieservice.go`, `internal/geniecli` | Genie Code CLI detection, streaming `genie exec --json` runner, and prompt/context wiring for SQL and notebooks |
| `projectservice.go`, `internal/projects`, `internal/bundles` | Local DABs projects, Lakeflow Job/Pipeline YAML authoring, stage-gate pipeline policies, GitHub Actions scaffolding, and streaming Databricks CLI bundle runner |
| `gitservice.go`, `internal/gitcli` | Portable `git` and `gh` CLI wrappers (GitHub Enterprise host support, diffs, commits, PRs, Actions run status) and Databricks Git Folder sync |
| `frontend/src` | React UI |
| `frontend/bindings` | Generated TypeScript bindings; do not edit |

## Where data lives

- Profiles: `~/.databrickscfg` (or `DATABRICKS_CONFIG_FILE`)
- App settings: `settings.json` in the per-user config folder under `dbx-desktop` (or `DBX_DESKTOP_CONFIG_DIR`)
- Query files: `Documents/dbx-desktop/<profile>/`, and notebooks in its `notebooks` folder, or wherever you open them from
- Query history: `history/<profile>.jsonl` next to `settings.json`
- Local copies of workspace files: `workspace/<profile>/` next to `settings.json`, and of workspace notebooks: `notebooks/<profile>/`. They hold edits until you save them to the workspace
- OAuth tokens: the Databricks CLI's own token cache. The app stores no credentials.

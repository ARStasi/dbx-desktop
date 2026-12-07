# Projects, Local IDE & Enterprise Promotion Spec

Design specification for turning `dbx-desktop` from a per-workspace companion into a local-first Databricks IDE with configurable multi-environment deployment and enterprise stage-gated promotion.

## Problem Statement

Developers want to author and iterate locally in `dbx-desktop` using the full backing of their Databricks environments (Unity Catalog, SQL warehouses, serverless Databricks Connect, all-purpose clusters, Genie Code CLI) and then promote cohesive sets of assets—**Notebooks**, **SQL files**, **Lakeflow Jobs**, and **Lakeflow Pipelines (SDP/DLT)**—across configurable environment topologies (such as `dev -> test -> prod`, `sandbox -> qa -> uat -> prod`, or single-workspace setups).

Because target audiences range from solo builders to tightly governed enterprises:
- Promotion topologies must be configurable, never hardcoded.
- Environments must support **mixed delivery modes**: fast direct deployment in dev/sandbox, diff-previewed guarded direct deployment where permitted, and **PR / GitHub Actions stage-gated promotion** (including **GitHub Enterprise**) where direct production deployment is restricted.
- Everything built in `dbx-desktop` must use open standards (**Databricks Asset Bundles `databricks.yml`** + **Git**) so CI/CD pipelines and teammates using the CLI or other editors work identically without lock-in.
- Zero credentials are stored by `dbx-desktop`: Databricks auth stays in `~/.databrickscfg` via the Databricks CLI; Git & GitHub Enterprise auth stay in local `git` / `gh` tooling.

---

## Core Concepts

### 1. Project (Cross-Workspace Local Folder)
A **Project** is a local directory (typically a Git repository) registered in `dbx-desktop`:
- Holds portable source assets:
  - Notebooks (`src/**/*.py`, Databricks source format `# COMMAND ----------` or plain Python modules)
  - SQL files (`src/**/*.sql`)
  - Lakeflow Jobs (`resources/*.job.yml` or `resources/*.yml` under `resources.jobs`)
  - Lakeflow Pipelines (`resources/*.pipeline.yml` or `resources/*.yml` under `resources.pipelines`)
  - Bundle manifest (`databricks.yml`)
  - Team-shared promotion pipeline policy (`.dbx-desktop/pipeline.json`, optional & committable)
  - GitHub Actions workflow (`.github/workflows/databricks-deploy.yml`, optional & generated on demand)
- **Scratchpad Graduation:** Any existing `.sql` or `.py` scratchpad file can be graduated into a new or existing Project, optionally initializing `databricks.yml` and Git.

### 2. Configurable Stage Pipeline & Teammate-Safe Profile Binding
A project defines an ordered list of **Stages** (e.g., `dev`, `test`, `prod`—or any custom names/count).
- **Portable repo config** (`databricks.yml` + `.dbx-desktop/pipeline.json`):
  - Stage name, display label, order, DABs target name, DABs mode (`development` / `production`), default variables (`catalog`, `schema`, `warehouse_id`, custom vars), workspace host URL (optional), and **delivery mode**:
    - `direct` — Fast-loop `databricks bundle validate` + `deploy` + `run`.
    - `guarded-direct` — Requires `validate` + `plan` diff review and workspace confirmation guardrails before `deploy`.
    - `pr-gated` — Blocks direct deploy in UI; validates locally, optionally runs a read-only `plan` drift check, creates/updates a promotion branch + GitHub/GHE Pull Request with the bundle plan summary, and tracks GitHub Actions runs and environment approval gates.
  - Optional GitHub Enterprise / Actions settings: `ciProvider` (`github-actions`), `githubEnvironment` (GitHub Environment name for stage-gate approval rules), `targetBranch` (e.g., `main`), `runnerLabel` (e.g., `ubuntu-latest` or self-hosted runner), `authMethod` (`oidc` or `sp-secret`).
- **Local per-user binding** (`settings.json`):
  - Maps `projectId -> stageName -> local ~/.databrickscfg profile name`.
  - Auto-matches profiles by workspace host URL when a teammate clones a repo so personal profile names never pollute Git.

### 3. Local IDE Experience Backed by Active Stage
While working in a Project, the developer selects an **Active Stage** (typically `dev`):
- **SQL files:** Edited with CodeMirror SQL, formatted, and executed against the active stage's SQL warehouse via `SQLService.RunQueryInFile`. Template variables (`${var.catalog}`, `${var.schema}`, etc.) from the active stage can be previewed and substituted automatically before execution.
- **Notebooks & Python scripts:** Edited in cell mode (`# COMMAND ----------`) or script mode and executed on serverless Databricks Connect or clusters via `NotebookService.RunCell` against the active stage's workspace.
- **Lakeflow Jobs & Pipelines:** Edited with a structured **Visual Form + Task DAG / Pipeline Preview** alongside a **Raw YAML** toggle, reading and writing standard DABs YAML under `resources/`.
- **Genie Code CLI:** Available inline against the project file and active stage's workspace profile, honoring the stage workspace's `SecurityPrefs.GenieMode`.

### 4. Databricks Asset Bundles (DABs) Engine
Powered by the locally installed Databricks Go CLI (`internal/dbcli`):
- `databricks bundle validate -t <target> --profile <profile> --output json`
- `databricks bundle summary -t <target> --profile <profile> --output json`
- `databricks bundle plan -t <target> --profile <profile> --output json` (parsed into structured Added / Modified / Recreated / Destroyed resource changes)
- `databricks bundle deploy -t <target> --profile <profile>` (streamed live to the UI via Wails events, cancellable)
- `databricks bundle run <resource_key> -t <target> --profile <profile>` (runs a Lakeflow Job or Pipeline directly on the target workspace with streaming logs)
- `databricks bundle destroy -t <target> --profile <profile>` (strictly guarded; blocked on `pr-gated` / `read-only` stages)

### 5. Built-In Git & GitHub Enterprise / Actions Integration
- **Git (`internal/gitcli`):**
  - Detects repo root, current branch, upstream tracking, ahead/behind counts, staged/unstaged/untracked changes, unified file diffs, recent commits, and remote URL (parsing both `github.com` and GitHub Enterprise hostnames for HTTPS and SSH remotes).
  - Supports `git init`, stage/unstage files, commit, create/switch branch, pull, push, and discard changes.
  - Optional Databricks Git Folder sync status/update when a stage binds a workspace Git Folder path.
- **GitHub / GitHub Enterprise (`gh` CLI with graceful fallback):**
  - Detects `gh` CLI and whether it is authenticated for the repo's remote host (supports `--hostname <ghe-host>` automatically).
  - Creates Pull Requests (`gh pr create`) with auto-generated promotion summaries and DABs plan output, or generates a pre-filled GHE compare/PR URL if `gh` is unavailable.
  - Lists open Pull Requests and recent **GitHub Actions workflow runs** (`gh run list` / `gh api`), surfacing workflow status, conclusions, jobs, and pending GitHub Environment approvals with direct links to review/approve in GitHub Enterprise.
  - **GitHub Actions Workflow Scaffolder:** Generates `.github/workflows/databricks-deploy.yml` matching the project's exact stages, environment protection gates, OIDC or Service Principal secret auth, and runner labels.

---

## Architecture & Packages

| Layer | Path | Responsibility |
|---|---|---|
| Settings persistence | `internal/settings` | Persist registered projects, last active project/stage, and local stage-to-profile bindings |
| Project & DABs model | `internal/projects` | Project discovery/scaffolding, file tree, scratchpad graduation, `databricks.yml` & Lakeflow Job/Pipeline YAML round-tripping, `.dbx-desktop/pipeline.json`, variable substitution, GitHub Actions workflow generation |
| DABs CLI runner | `internal/bundles` | Streaming `databricks bundle validate/plan/deploy/run/summary/destroy` execution and structured JSON plan/validation parsing |
| Git & GHE CLI runner | `internal/gitcli` | Portable `git` and `gh` CLI wrappers (GHE host detection, status, diff, stage, commit, branch, push/pull, PR creation, Actions run polling) |
| Wails services | `projectservice.go`, `gitservice.go` | Exposed Go methods + Wails streaming events (`bundle-event`) enforcing workspace `SecurityPrefs` |
| Frontend UI | `frontend/src/projects/*` | Projects workspace view, file tree, inline SQL/Notebook/YAML/Job/Pipeline editors, Promotion Pipeline bar & diff viewer, Git panel, GitHub Actions & GHE PR panel, Workflow Generator & Scratchpad Graduation dialogs |

---

## Security & Portability Invariants
- Never store Git, GitHub, or Databricks credentials in `settings.json` or project files.
- Always hide spawned CLI console windows on Windows (`proc_windows.go` / `proc_other.go`).
- Respect every target workspace's `SecurityPrefs`:
  - `read-only` workspaces can never be directly deployed or destroyed.
  - `strict` / `prod` workspaces require typed confirmation even if a stage is marked `guarded-direct`.
  - `pr-gated` stages reject direct deploy calls at the Go service boundary (not just in React).
- Sanitize all file operations so reads/writes cannot escape the registered project root.

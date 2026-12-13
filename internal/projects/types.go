// Package projects manages local Databricks projects backed by Databricks Asset
// Bundles (databricks.yml), Lakeflow Job and Pipeline definitions, configurable
// multi-stage promotion pipelines, and GitHub Actions workflow scaffolding.
package projects

// Delivery modes for a stage in a promotion pipeline.
const (
	DeliveryDirect        = "direct"
	DeliveryGuardedDirect = "guarded-direct"
	DeliveryPRGated       = "pr-gated"
)

// StageConfig describes one deployment environment in a project's pipeline.
// It is portable across teammates: it never stores local ~/.databrickscfg
// profile names (those live in each user's settings.json).
type StageConfig struct {
	Name              string            `json:"name"`
	Label             string            `json:"label"`
	Target            string            `json:"target"`                      // DABs target name in databricks.yml
	Mode              string            `json:"mode"`                        // "development" | "production"
	Delivery          string            `json:"delivery"`                    // "direct" | "guarded-direct" | "pr-gated"
	Host              string            `json:"host,omitempty"`              // Optional workspace URL for auto-matching profiles
	GitHubEnvironment string            `json:"githubEnvironment,omitempty"` // GitHub Environment name for stage-gate approvals
	GitFolderPath     string            `json:"gitFolderPath,omitempty"`     // Optional Databricks Git Folder path
	Catalog           string            `json:"catalog,omitempty"`
	Schema            string            `json:"schema,omitempty"`
	WarehouseID       string            `json:"warehouseId,omitempty"`
	Variables         map[string]string `json:"variables,omitempty"`
	RequirePlan       bool              `json:"requirePlan,omitempty"`
	RequiredChecks    []string          `json:"requiredChecks,omitempty"`
	RequireTests      bool              `json:"requireTests,omitempty"`
}

// PipelineConfig is stored in .dbx-desktop/pipeline.json inside a project repo
// so teams share the same environment topology and stage-gate rules.
type PipelineConfig struct {
	Version       int           `json:"version"`
	CIProvider    string        `json:"ciProvider"`            // "github-actions" | "none"
	DefaultBranch string        `json:"defaultBranch"`         // e.g. "main"
	RunnerLabel   string        `json:"runnerLabel,omitempty"` // e.g. "ubuntu-latest" or self-hosted
	AuthMethod    string        `json:"authMethod,omitempty"`  // "oidc" | "sp-secret"
	GitHubHost    string        `json:"githubHost,omitempty"`  // Optional GHE hostname override
	Stages        []StageConfig `json:"stages"`
}

// BundleVar describes a variable declared in databricks.yml.
type BundleVar struct {
	Description string `json:"description,omitempty"`
	Default     string `json:"default,omitempty"`
}

// BundleTarget describes a target entry in databricks.yml.
type BundleTarget struct {
	Name      string            `json:"name"`
	Mode      string            `json:"mode,omitempty"`
	Default   bool              `json:"default,omitempty"`
	Host      string            `json:"host,omitempty"`
	RootPath  string            `json:"rootPath,omitempty"`
	Variables map[string]string `json:"variables,omitempty"`
}

// BundleManifest is a structured view of databricks.yml.
type BundleManifest struct {
	Exists    bool                    `json:"exists"`
	Path      string                  `json:"path"`
	Name      string                  `json:"name"`
	Include   []string                `json:"include"`
	Variables map[string]BundleVar    `json:"variables"`
	Targets   map[string]BundleTarget `json:"targets"`
	RawYAML   string                  `json:"rawYaml"`
}

// FileNode represents a file or folder inside a project tree.
type FileNode struct {
	Name     string     `json:"name"`
	RelPath  string     `json:"relPath"`
	AbsPath  string     `json:"absPath"`
	IsDir    bool       `json:"isDir"`
	Kind     string     `json:"kind"` // folder, sql, notebook, python, job, pipeline, bundle, workflow, yaml, markdown, other
	Children []FileNode `json:"children,omitempty"`
}

// JobTask models a single task inside a Lakeflow Job DABs resource.
type JobTask struct {
	TaskKey           string            `json:"taskKey"`
	Description       string            `json:"description,omitempty"`
	Kind              string            `json:"kind"` // "notebook" | "sql" | "python" | "pipeline"
	Path              string            `json:"path,omitempty"`
	PipelineKey       string            `json:"pipelineKey,omitempty"`
	WarehouseID       string            `json:"warehouseId,omitempty"`
	ExistingClusterID string            `json:"existingClusterId,omitempty"`
	EnvironmentKey    string            `json:"environmentKey,omitempty"`
	DependsOn         []string          `json:"dependsOn,omitempty"`
	Parameters        map[string]string `json:"parameters,omitempty"`
}

// JobResource models a Lakeflow Job defined under resources.jobs in DABs YAML.
type JobResource struct {
	Key               string            `json:"key"`
	FilePath          string            `json:"filePath"` // Relative path inside project
	Name              string            `json:"name"`
	Description       string            `json:"description,omitempty"`
	ScheduleCron      string            `json:"scheduleCron,omitempty"`
	ScheduleTimezone  string            `json:"scheduleTimezone,omitempty"`
	PauseStatus       string            `json:"pauseStatus,omitempty"` // "PAUSED" | "UNPAUSED"
	MaxConcurrentRuns int               `json:"maxConcurrentRuns,omitempty"`
	Tasks             []JobTask         `json:"tasks"`
	Parameters        map[string]string `json:"parameters,omitempty"`
	Tags              map[string]string `json:"tags,omitempty"`
	RawYAML           string            `json:"rawYaml,omitempty"`
}

// PipelineLibrary models a notebook, file, or glob source in a Lakeflow Pipeline.
type PipelineLibrary struct {
	Kind string `json:"kind"` // "notebook" | "file" | "glob"
	Path string `json:"path"`
}

// PipelineResource models a Lakeflow Declarative Pipeline under resources.pipelines.
type PipelineResource struct {
	Key           string            `json:"key"`
	FilePath      string            `json:"filePath"` // Relative path inside project
	Name          string            `json:"name"`
	Catalog       string            `json:"catalog,omitempty"`
	Schema        string            `json:"schema,omitempty"`
	Target        string            `json:"target,omitempty"`
	Serverless    bool              `json:"serverless"`
	Continuous    bool              `json:"continuous,omitempty"`
	Development   bool              `json:"development,omitempty"`
	Channel       string            `json:"channel,omitempty"` // "CURRENT" | "PREVIEW"
	Edition       string            `json:"edition,omitempty"` // "CORE" | "PRO" | "ADVANCED"
	Photon        bool              `json:"photon,omitempty"`
	Libraries     []PipelineLibrary `json:"libraries"`
	Configuration map[string]string `json:"configuration,omitempty"`
	RawYAML       string            `json:"rawYaml,omitempty"`
}

// ResourceInventory holds all discovered Lakeflow Jobs and Pipelines in a project.
type ResourceInventory struct {
	Jobs      []JobResource      `json:"jobs"`
	Pipelines []PipelineResource `json:"pipelines"`
}

// ScaffoldRequest defines inputs for creating a new local Databricks project.
type ScaffoldRequest struct {
	ParentDir         string        `json:"parentDir"`
	Name              string        `json:"name"`
	Stages            []StageConfig `json:"stages"`
	IncludeSampleJob  bool          `json:"includeSampleJob"`
	IncludeSamplePipe bool          `json:"includeSamplePipe"`
	GenerateActions   bool          `json:"generateActions"`
	InitGit           bool          `json:"initGit"`
	DefaultBranch     string        `json:"defaultBranch,omitempty"`
	RunnerLabel       string        `json:"runnerLabel,omitempty"`
	AuthMethod        string        `json:"authMethod,omitempty"`
}

// GraduateRequest promotes an existing local scratchpad file into a project.
type GraduateRequest struct {
	SourcePath     string        `json:"sourcePath"`
	Kind           string        `json:"kind"` // "sql" | "notebook" | "python"
	ProjectDir     string        `json:"projectDir"`
	ProjectName    string        `json:"projectName"`
	CreateNew      bool          `json:"createNew"`
	AddJobTask     bool          `json:"addJobTask"`
	InitGit        bool          `json:"initGit"`
	Stages         []StageConfig `json:"stages,omitempty"`
	GenerateAction bool          `json:"generateAction"`
}

// Substitution describes one variable replaced during local IDE execution.
type Substitution struct {
	Token string `json:"token"`
	Value string `json:"value"`
}

// ResolvedText is the output of substituting stage variables into SQL or code.
type ResolvedText struct {
	Text          string         `json:"text"`
	Substitutions []Substitution `json:"substitutions"`
	Unresolved    []string       `json:"unresolved"`
}

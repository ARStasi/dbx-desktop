package projects

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"strings"
)

//go:embed ci_checks.py
var ciChecks string

// GenerateGitHubActions renders a GitHub Actions workflow YAML compatible with
// both GitHub.com and GitHub Enterprise Server, implementing PR validation,
// bundle plan summaries, and stage-gated multi-environment deployments via
// GitHub Environments.
func GenerateGitHubActions(projectName string, cfg PipelineConfig) string {
	normalizePipeline(&cfg)
	if projectName == "" {
		projectName = "Databricks Bundle"
	}
	branch := cfg.DefaultBranch
	runner := cfg.RunnerLabel
	useOIDC := cfg.AuthMethod != "sp-secret"

	var b strings.Builder
	fmt.Fprintf(&b, "name: Deploy %s\n\n", projectName)
	b.WriteString("on:\n")
	b.WriteString("  pull_request:\n")
	fmt.Fprintf(&b, "    branches: [%s]\n", branch)
	b.WriteString("  push:\n")
	fmt.Fprintf(&b, "    branches: [%s]\n", branch)
	b.WriteString("  workflow_dispatch:\n")
	b.WriteString("    inputs:\n")
	b.WriteString("      target:\n")
	b.WriteString("        description: \"Target stage to deploy (blank runs full pipeline)\"\n")
	b.WriteString("        required: false\n")
	b.WriteString("        type: string\n\n")

	if useOIDC {
		b.WriteString("permissions:\n")
		b.WriteString("  id-token: write\n")
		b.WriteString("  contents: read\n")
		b.WriteString("  pull-requests: write\n\n")
	} else {
		b.WriteString("permissions:\n")
		b.WriteString("  contents: read\n")
		b.WriteString("  pull-requests: write\n\n")
	}

	b.WriteString("jobs:\n")

	// 1. Validate job runs on every PR and push.
	firstTarget := "dev"
	if len(cfg.Stages) > 0 {
		firstTarget = cfg.Stages[0].Target
	}
	b.WriteString("  validate:\n")
	b.WriteString("    name: Validate & Plan Bundle\n")
	fmt.Fprintf(&b, "    runs-on: %s\n", runner)
	b.WriteString("    steps:\n")
	b.WriteString("      - name: Checkout repository\n")
	b.WriteString("        uses: actions/checkout@v4\n\n")
	b.WriteString("      - name: Install Databricks CLI\n")
	b.WriteString("        uses: databricks/setup-cli@main\n\n")
	fmt.Fprintf(&b, "      - name: Validate bundle (%s)\n", firstTarget)
	b.WriteString("        run: |\n")
	fmt.Fprintf(&b, "          databricks bundle validate -t %s\n", firstTarget)
	if len(cfg.Stages) > 0 && cfg.Stages[0].Host != "" {
		b.WriteString("        env:\n")
		fmt.Fprintf(&b, "          DATABRICKS_HOST: %s\n", cfg.Stages[0].Host)
	}
	b.WriteString("\n")

	// 2. Sequential stage deployment jobs with GitHub Environment approval gates.
	prevJob := "validate"
	for _, st := range cfg.Stages {
		jobID := "deploy_" + Slug(st.Name)
		target := st.Target
		if target == "" {
			target = st.Name
		}
		ghEnv := st.GitHubEnvironment
		if ghEnv == "" {
			ghEnv = st.Name
		}

		fmt.Fprintf(&b, "  %s:\n", jobID)
		fmt.Fprintf(&b, "    name: Deploy to %s (%s)\n", st.Label, target)
		fmt.Fprintf(&b, "    needs: [%s]\n", prevJob)
		fmt.Fprintf(&b, "    if: (github.event_name == 'push' && github.ref == 'refs/heads/%s') || (github.event_name == 'workflow_dispatch' && (inputs.target == '' || inputs.target == '%s'))\n", branch, target)
		fmt.Fprintf(&b, "    runs-on: %s\n", runner)
		// GitHub Environments enforce manual reviewers, wait timers, and branch rules in GHE.
		fmt.Fprintf(&b, "    environment: %s\n", ghEnv)
		b.WriteString("    env:\n")
		if st.Host != "" {
			fmt.Fprintf(&b, "      DATABRICKS_HOST: ${{ vars.DATABRICKS_HOST || '%s' }}\n", st.Host)
		} else {
			b.WriteString("      DATABRICKS_HOST: ${{ vars.DATABRICKS_HOST }}\n")
		}
		if useOIDC {
			b.WriteString("      DATABRICKS_AUTH_TYPE: github-oidc\n")
			b.WriteString("      DATABRICKS_CLIENT_ID: ${{ vars.DATABRICKS_CLIENT_ID }}\n")
		} else {
			b.WriteString("      DATABRICKS_CLIENT_ID: ${{ secrets.DATABRICKS_CLIENT_ID }}\n")
			b.WriteString("      DATABRICKS_CLIENT_SECRET: ${{ secrets.DATABRICKS_CLIENT_SECRET }}\n")
		}
		b.WriteString("    steps:\n")
		b.WriteString("      - name: Checkout repository\n")
		b.WriteString("        uses: actions/checkout@v4\n\n")
		b.WriteString("      - name: Install Databricks CLI\n")
		b.WriteString("        uses: databricks/setup-cli@main\n\n")
		fmt.Fprintf(&b, "      - name: Validate & Plan (%s)\n", target)
		b.WriteString("        run: |\n")
		fmt.Fprintf(&b, "          databricks bundle validate -t %s\n", target)
		if st.RequirePlan {
			fmt.Fprintf(&b, "          echo \"### Bundle Plan (%s)\" >> \"$GITHUB_STEP_SUMMARY\"\n", target)
			b.WriteString("          echo '```' >> \"$GITHUB_STEP_SUMMARY\"\n")
			fmt.Fprintf(&b, "          databricks bundle plan -t %s >> \"$GITHUB_STEP_SUMMARY\" || true\n", target)
			b.WriteString("          echo '```' >> \"$GITHUB_STEP_SUMMARY\"\n")
		}
		b.WriteString("\n")
		if len(st.RequiredChecks) > 0 {
			config, _ := json.Marshal(map[string]any{
				"name": st.Name, "catalog": st.CheckValue("catalog", st.Catalog),
				"schema": st.CheckValue("schema", st.Schema), "warehouse": st.CheckValue("warehouse_id", st.WarehouseID),
				"checks": st.RequiredChecks})
			b.WriteString("      - name: Run required project checks\n        timeout-minutes: 60\n        shell: python\n        env:\n")
			b.WriteString("          DBX_TEST_WAREHOUSE: ${{ vars.DBX_TEST_WAREHOUSE }}\n          DBX_TEST_CLUSTER: ${{ vars.DBX_TEST_CLUSTER }}\n")
			fmt.Fprintf(&b, "          DBX_CHECK_STAGE: '%s'\n", strings.ReplaceAll(string(config), "'", "''"))
			b.WriteString("        run: |\n")
			for _, line := range strings.Split(ciChecks, "\n") {
				b.WriteString("          " + line + "\n")
			}
		}
		fmt.Fprintf(&b, "      - name: Deploy bundle (%s)\n", target)
		fmt.Fprintf(&b, "        run: databricks bundle deploy -t %s --force-lock\n\n", target)

		prevJob = jobID
	}

	return b.String()
}

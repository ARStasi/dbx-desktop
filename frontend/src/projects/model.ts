import type { Workspace } from "../../bindings/dbx-desktop";
import type { JobTask, StageConfig } from "../../bindings/dbx-desktop/internal/projects/models";

function wsSecurity(ws: Workspace): { readOnly: boolean; level: string; confirmWrites: boolean } {
  const s = ws.meta.security;
  if (s?.customized) {
    const readOnly = !!s.readOnly || s.level === "read-only";
    return {
      readOnly,
      level: readOnly ? "read-only" : s.level || "standard",
      confirmWrites: readOnly || !!s.confirmWrites,
    };
  }
  return {
    readOnly: false,
    level: ws.meta.prod ? "strict" : "standard",
    confirmWrites: !!ws.meta.prod,
  };
}

export type DeliveryMode = "direct" | "guarded-direct" | "pr-gated";

export interface StagePreset {
  id: string;
  label: string;
  description: string;
  stages: StageConfig[];
}

export const STAGE_PRESETS: StagePreset[] = [
  {
    id: "enterprise-3",
    label: "Enterprise 3-Stage (Dev → Test → Prod)",
    description: "Direct deploy to Dev, diff-previewed deploy to Test, PR + GitHub Actions stage gate for Prod.",
    stages: [
      {
        name: "dev",
        label: "Development",
        target: "dev",
        mode: "development",
        delivery: "direct",
        catalog: "dev_catalog",
        schema: "default",
        variables: {},
        requirePlan: false,
        requireTests: false,
      },
      {
        name: "test",
        label: "Test / QA",
        target: "test",
        mode: "development",
        delivery: "guarded-direct",
        githubEnvironment: "test",
        catalog: "test_catalog",
        schema: "default",
        variables: {},
        requirePlan: true,
        requireTests: true,
      },
      {
        name: "prod",
        label: "Production",
        target: "prod",
        mode: "production",
        delivery: "pr-gated",
        githubEnvironment: "prod",
        catalog: "prod_catalog",
        schema: "analytics",
        variables: {},
        requirePlan: true,
        requireTests: true,
      },
    ],
  },
  {
    id: "enterprise-4",
    label: "Enterprise 4-Stage (Sandbox → Dev → UAT → Prod)",
    description: "Personal sandbox + shared Dev, PR-gated UAT and Production environments.",
    stages: [
      {
        name: "sandbox",
        label: "Sandbox",
        target: "sandbox",
        mode: "development",
        delivery: "direct",
        catalog: "sandbox",
        schema: "default",
        variables: {},
      },
      {
        name: "dev",
        label: "Development",
        target: "dev",
        mode: "development",
        delivery: "guarded-direct",
        githubEnvironment: "dev",
        catalog: "dev_catalog",
        schema: "default",
        variables: {},
        requirePlan: true,
      },
      {
        name: "uat",
        label: "UAT",
        target: "uat",
        mode: "production",
        delivery: "pr-gated",
        githubEnvironment: "uat",
        catalog: "uat_catalog",
        schema: "default",
        variables: {},
        requirePlan: true,
        requireTests: true,
      },
      {
        name: "prod",
        label: "Production",
        target: "prod",
        mode: "production",
        delivery: "pr-gated",
        githubEnvironment: "prod",
        catalog: "prod_catalog",
        schema: "analytics",
        variables: {},
        requirePlan: true,
        requireTests: true,
      },
    ],
  },
  {
    id: "two-stage",
    label: "2-Stage (Dev → Prod)",
    description: "Lean workflow: direct deploy in Dev and PR-gated promotion to Prod.",
    stages: [
      {
        name: "dev",
        label: "Development",
        target: "dev",
        mode: "development",
        delivery: "direct",
        catalog: "dev_catalog",
        schema: "default",
        variables: {},
      },
      {
        name: "prod",
        label: "Production",
        target: "prod",
        mode: "production",
        delivery: "pr-gated",
        githubEnvironment: "prod",
        catalog: "prod_catalog",
        schema: "default",
        variables: {},
        requirePlan: true,
      },
    ],
  },
  {
    id: "solo",
    label: "Single Workspace (Direct)",
    description: "Fast local-to-workspace bundle deploys for solo prototyping.",
    stages: [
      {
        name: "dev",
        label: "Workspace",
        target: "dev",
        mode: "development",
        delivery: "direct",
        catalog: "main",
        schema: "default",
        variables: {},
      },
    ],
  },
];

export function deliveryLabel(delivery: string | undefined): string {
  switch (delivery) {
    case "direct":
      return "Direct";
    case "guarded-direct":
      return "Guarded";
    case "pr-gated":
      return "PR / GHE Gate";
    default:
      return "Direct";
  }
}

export function deliveryTone(delivery: string | undefined): "ok" | "warn" | "gate" {
  switch (delivery) {
    case "pr-gated":
      return "gate";
    case "guarded-direct":
      return "warn";
    default:
      return "ok";
  }
}

export function canDirectDeploy(stage: StageConfig | undefined, ws: Workspace | undefined): {
  allowed: boolean;
  reason: string;
} {
  if (!stage) return { allowed: false, reason: "Select a stage first." };
  if (stage.delivery === "pr-gated") {
    return {
      allowed: false,
      reason: `${stage.label} is PR / GitHub Actions gated. Use Promote via PR to trigger the approval workflow.`,
    };
  }
  if (!ws) {
    return { allowed: false, reason: `Bind a workspace profile to ${stage.label} before deploying.` };
  }
  const sec = wsSecurity(ws);
  if (sec.readOnly) {
    return {
      allowed: false,
      reason: `Workspace "${ws.meta.nickname || ws.profile.name}" is read-only — direct deploy is blocked.`,
    };
  }
  return { allowed: true, reason: "" };
}

export function needsDeployConfirmation(stage: StageConfig | undefined, ws: Workspace | undefined): {
  required: boolean;
  typed: boolean;
} {
  if (!stage) return { required: false, typed: false };
  const sec = ws ? wsSecurity(ws) : null;
  if (sec?.level === "strict" || ws?.meta.prod || stage.mode === "production") {
    return { required: true, typed: true };
  }
  if (stage.delivery === "guarded-direct" || sec?.confirmWrites) {
    return { required: true, typed: false };
  }
  return { required: false, typed: false };
}

export function nextStage(stages: StageConfig[], currentName: string): StageConfig | undefined {
  const idx = stages.findIndex((s) => s.name === currentName);
  if (idx < 0 || idx + 1 >= stages.length) return undefined;
  return stages[idx + 1];
}

export interface DiffLine {
  kind: "meta" | "hunk" | "add" | "del" | "ctx";
  text: string;
}

export function parseUnifiedDiff(diff: string): DiffLine[] {
  if (!diff.trim()) return [];
  return diff.replace(/\r\n/g, "\n").split("\n").map((text) => {
    if (text.startsWith("@@")) return { kind: "hunk", text };
    if (text.startsWith("+++") || text.startsWith("---") || text.startsWith("diff ") || text.startsWith("index ")) {
      return { kind: "meta", text };
    }
    if (text.startsWith("+")) return { kind: "add", text };
    if (text.startsWith("-")) return { kind: "del", text };
    return { kind: "ctx", text };
  });
}

/**
 * Arranges Lakeflow Job tasks into left-to-right dependency layers for the
 * visual DAG preview. Cycles fall back safely to the next layer.
 */
export function computeTaskLayers(tasks: JobTask[]): JobTask[][] {
  if (!tasks.length) return [];
  const byKey = new Map<string, JobTask>();
  for (const t of tasks) {
    if (t.taskKey) byKey.set(t.taskKey, t);
  }
  const memo = new Map<string, number>();
  const visiting = new Set<string>();

  const depthOf = (key: string): number => {
    if (memo.has(key)) return memo.get(key)!;
    if (visiting.has(key)) return 0;
    visiting.add(key);
    const task = byKey.get(key);
    let d = 0;
    for (const dep of task?.dependsOn ?? []) {
      if (byKey.has(dep)) {
        d = Math.max(d, depthOf(dep) + 1);
      }
    }
    visiting.delete(key);
    memo.set(key, d);
    return d;
  };

  const layers: JobTask[][] = [];
  for (const t of tasks) {
    const d = t.taskKey ? depthOf(t.taskKey) : 0;
    while (layers.length <= d) layers.push([]);
    layers[d].push(t);
  }
  return layers;
}

export function fileKindBadge(kind: string): string {
  switch (kind) {
    case "notebook":
      return "NB";
    case "sql":
      return "SQL";
    case "python":
      return "PY";
    case "job":
      return "JOB";
    case "pipeline":
      return "PIPE";
    case "bundle":
      return "DAB";
    case "workflow":
      return "CI";
    case "yaml":
      return "YML";
    case "markdown":
      return "MD";
    default:
      return "TXT";
  }
}

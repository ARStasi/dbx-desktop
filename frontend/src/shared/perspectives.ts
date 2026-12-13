import type { WorkspaceView } from "../workspaces/model.ts";

export const names = ["Classic", "Developer", "Analyst", "Admin", "Custom"] as const;
export type Perspective = (typeof names)[number];
export const titles: Record<WorkspaceView, string> = {
  overview: "Overview",
  jobs: "Jobs & Pipelines",
  data: "Data Explorer",
  sql: "SQL",
  notebooks: "Notebooks",
  insights: "Insights",
  secrets: "Secrets",
  volumes: "Volumes",
};
const presets: Record<Perspective, WorkspaceView[]> = {
  Classic: [],
  Developer: ["jobs", "notebooks", "sql"],
  Analyst: ["data", "sql", "volumes"],
  Admin: ["insights", "jobs", "data"],
  Custom: [],
};
export function pins(mode: Perspective, custom: WorkspaceView[], available: WorkspaceView[]) {
  return [...new Set(mode === "Custom" ? custom : presets[mode])].filter((view) => available.includes(view));
}
export function perspective(key: string): Perspective {
  const value = localStorage.getItem(key);
  return names.find((n) => n === value) ?? "Classic";
}

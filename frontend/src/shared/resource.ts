/** Server identifiers stay strings even when they contain only digits. */
export interface ResourceRef {
  profile: string;
  workspaceId: string;
  user: string;
  kind: "run" | "job" | "pipeline" | "table" | "notebook" | "project" | "insights";
  id: string;
  accountId?: string;
  metastoreId?: string;
  parent?: string;
  attempt?: string;
  from?: number;
  to?: number;
  projectId?: string;
  stage?: string;
}

export interface Evidence {
  source: string;
  scope: string;
  fetchedAt: number;
  latest?: number;
  coverage: "complete" | "partial" | "unknown";
  truncated?: boolean;
  error?: string;
}

export type Permission = "allowed" | "denied" | "unknown";

export function sameIdentity(
  ref: Pick<ResourceRef, "profile" | "workspaceId" | "user">,
  current:
    | {
        profile: string;
        workspaceId: string;
        user: string;
        authError?: string;
      }
    | undefined
    | null,
) {
  return (
    !!current &&
    !current.authError &&
    !!ref.user &&
    !!ref.workspaceId &&
    current.workspaceId === ref.workspaceId &&
    current.profile === ref.profile &&
    current.user === ref.user
  );
}

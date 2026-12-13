import { useEffect, useRef, useState } from "react";
import type { OperationsIdentity } from "../../bindings/dbx-desktop";
import { records, type Rec } from "../insights/model";
import { runReport } from "./reportRequest";
import { reportReading } from "./watchStore";
import { errorText } from "../lib";

export type Scope = { ids: string[]; from: string; until: string; tag?: string };
export type Context = { who: OperationsIdentity; warehouse: string; scope: Scope };
export type Section = {
  rows?: Rec[];
  sql?: string;
  at?: number;
  error?: string;
  loading?: boolean;
  truncated?: boolean;
};

// Owner components are keyed by reporting identity, selected IDs, time and warehouse.
// The per-source token prevents an old cancellation from replacing a later retry.
export function useReport({ who, warehouse, scope }: Context) {
  const pending = useRef(new Map<string, ReturnType<typeof runReport>>());
  const [sections, set] = useState<Record<string, Section>>({});
  useEffect(() => {
    const requests = pending.current;
    return () => {
      for (const p of requests.values()) void p.cancel();
      requests.clear();
    };
  }, []);
  const run = (metric: string, selected = scope) => {
    const requests = pending.current;
    if (!warehouse || !selected.ids.length || requests.has(metric)) return;
    const p = runReport(who, warehouse, metric, selected);
    requests.set(metric, p);
    set((cur) => ({ ...cur, [metric]: { loading: true } }));
    const finish = (section: Section) => {
      if (requests.get(metric) !== p) return;
      requests.delete(metric);
      set((cur) => ({ ...cur, [metric]: { ...section, at: Date.now() } }));
      reportReading({ who, warehouse, scope: selected }, metric, section.rows ?? [], !!section.truncated);
    };
    p.then(({ result, sql }) => finish({ rows: records(result), sql, truncated: result.truncated })).catch((err) =>
      finish({ error: errorText(err) }),
    );
  };
  const cancel = () => {
    for (const [metric, p] of pending.current) {
      pending.current.delete(metric);
      void p.cancel();
      set((cur) => ({ ...cur, [metric]: { error: "Cancelled", at: Date.now() } }));
    }
  };
  return { sections, run, cancel, busy: Object.values(sections).some((s) => s.loading) };
}

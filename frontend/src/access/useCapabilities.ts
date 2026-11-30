import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AccessService, type Capabilities } from "../../bindings/dbx-desktop";
import { errorText } from "../lib";

export type CapabilityState = {
  caps: Capabilities | null;
  loading: boolean;
  error: string;
  /**
   * Whether to show a feature. Core features stay visible until a check says
   * otherwise; new, access-dependent ones (pass `optIn`) appear only once a
   * check confirms them, so nothing flashes in and out.
   */
  has: (id: string, optIn?: boolean) => boolean;
  recheck: () => void;
  /** Reloads after a report showed missing access, without a full recheck. */
  reload: () => void;
};

/** What the signed-in user can do in a workspace, checked against Databricks. */
export function useCapabilities(profile: string | undefined, authEpoch: number): CapabilityState {
  const [caps, setCaps] = useState<Capabilities | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const current = useRef(profile);
  current.current = profile;

  const load = useCallback(
    async (refresh: boolean) => {
      if (!profile) return;
      setLoading(true);
      try {
        const c = await AccessService.Capabilities(profile, refresh);
        if (current.current !== profile) return;
        setCaps(c);
        setError("");
      } catch (e) {
        if (current.current === profile) setError(errorText(e));
      } finally {
        if (current.current === profile) setLoading(false);
      }
    },
    [profile],
  );

  useEffect(() => {
    setCaps(null);
    // A new sign-in can change who the user is, so check from scratch.
    load(authEpoch > 0);
  }, [load, authEpoch]);

  const has = useCallback(
    (id: string, optIn = false) => {
      if (!caps || caps.authError) return !optIn;
      const f = (caps.features ?? []).find((x) => x.id === id);
      return f ? f.available : !optIn;
    },
    [caps],
  );

  const recheck = useCallback(() => load(true), [load]);
  const reload = useCallback(() => load(false), [load]);
  return useMemo(() => ({ caps, loading, error, has, recheck, reload }), [caps, loading, error, has, recheck, reload]);
}

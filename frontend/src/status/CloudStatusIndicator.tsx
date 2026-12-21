import { memo } from "react";
import { watchSummary } from "./health";
import { useCloudStatus, type CloudStatusState } from "./useCloudStatus";
import "./status.css";

export function HealthDot({ health }: { health: string }) {
  return <span className={`health-dot health-${health}`} aria-hidden="true" />;
}

export const CloudStatusIndicator = memo(function CloudStatusIndicator({
  state: propState,
  active,
  onOpen,
}: {
  state?: CloudStatusState;
  active: boolean;
  onOpen: () => void;
}) {
  const storeState = useCloudStatus();
  const state = propState ?? storeState;
  const summary = watchSummary(state.providers, state.watch, state.now);
  const unavailable = !state.ready || !!state.error;
  const text = state.watchError && !state.ready ? "Could not load watched regions"
    : !state.ready ? "Loading watched regions…" : state.error ? "Status unavailable" : summary.text;
  return (
    <button className="rail-item cloud-indicator" aria-current={active ? "page" : undefined} onClick={onOpen} title={text}>
      <HealthDot health={unavailable ? "unknown" : summary.health} />
      <span className="cloud-indicator-copy"><span>Cloud status</span><small aria-live="polite">{text}</small></span>
    </button>
  );
});

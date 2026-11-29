import { useEffect, useRef, useState } from "react";
import "./splash.css";

const NAME = "dbx-desktop";
const SPARKS = 8;

/** Shortest time the intro plays, so it never flickers past on a fast start. */
const MIN_MS = 1900;
/** Longest it waits for the app before getting out of the way anyway. */
const MAX_MS = 4500;
const EXIT_MS = 520;

const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

/**
 * Launch intro: the app icon's three layers drop onto the tile, the name
 * rises in, and the whole thing lifts away once the app has loaded.
 * Any click or key skips it.
 */
export function Splash(props: { ready: boolean; onDone: () => void }) {
  const [leaving, setLeaving] = useState(false);
  const [minDone, setMinDone] = useState(false);
  const reduced = useRef(reducedMotion()).current;
  const onDone = useRef(props.onDone);
  onDone.current = props.onDone;

  useEffect(() => {
    const min = window.setTimeout(() => setMinDone(true), reduced ? 250 : MIN_MS);
    const max = window.setTimeout(() => setLeaving(true), MAX_MS);
    return () => {
      window.clearTimeout(min);
      window.clearTimeout(max);
    };
  }, [reduced]);

  useEffect(() => {
    if (props.ready && minDone) setLeaving(true);
  }, [props.ready, minDone]);

  useEffect(() => {
    if (!leaving) return;
    const t = window.setTimeout(() => onDone.current(), reduced ? 200 : EXIT_MS);
    return () => window.clearTimeout(t);
  }, [leaving, reduced]);

  useEffect(() => {
    const skip = () => setLeaving(true);
    window.addEventListener("keydown", skip);
    return () => window.removeEventListener("keydown", skip);
  }, []);

  return (
    <div
      className={`splash${leaving ? " leaving" : ""}${props.ready ? " ready" : ""}`}
      onClick={() => setLeaving(true)}
      role="status"
      aria-label="Starting dbx-desktop"
    >
      <div className="splash-glow" aria-hidden="true" />
      <div className="splash-stage" aria-hidden="true">
        <div className="splash-logo">
          <svg viewBox="0 0 1024 1024" width="120" height="120">
            <defs>
              <clipPath id="splash-tile">
                <rect x="64" y="64" width="896" height="896" rx="200" />
              </clipPath>
              <linearGradient id="splash-shine" x1="0" x2="1" y1="0" y2="0">
                <stop offset="0" stopColor="#fff" stopOpacity="0" />
                <stop offset="0.5" stopColor="#fff" stopOpacity="0.55" />
                <stop offset="1" stopColor="#fff" stopOpacity="0" />
              </linearGradient>
            </defs>
            <g className="splash-tile">
              <rect x="64" y="64" width="896" height="896" rx="200" fill="#C40012" />
              <g clipPath="url(#splash-tile)">
                <g transform="translate(3.83 0.58) scale(0.813067)">
                  <g className="splash-layer l1">
                    <path
                      d="M346 755 588 884Q624 905 660 884L898 755 953 784C991 804 991 842 953 862L660 1024Q624 1044 588 1024L285 862C247 842 247 804 285 784Z"
                      fill="#FF1D2B"
                    />
                  </g>
                  <g className="splash-layer l2">
                    <path
                      d="M346 575 588 704Q624 724 660 704L898 575 953 605C991 625 991 663 953 683L660 846Q624 866 588 846L285 683C247 663 247 625 285 605Z"
                      fill="#FF434C"
                    />
                  </g>
                  <g className="splash-layer l3">
                    <path
                      d="M589 276C610 264 636 264 658 276L948 430C986 450 986 487 948 507L658 663C636 676 610 676 588 663L292 507C255 487 255 450 292 430Z"
                      fill="#FF7B82"
                    />
                  </g>
                </g>
                <rect className="splash-shine" x="-420" y="0" width="320" height="1024" fill="url(#splash-shine)" />
              </g>
            </g>
          </svg>
          {Array.from({ length: SPARKS }, (_, i) => (
            <span key={i} className="splash-spark" style={{ ["--a" as string]: `${(360 / SPARKS) * i + 22}deg`, ["--i" as string]: i }} />
          ))}
        </div>
        <div className="splash-name">
          {[...NAME].map((ch, i) => (
            <span key={i} style={{ ["--i" as string]: i }}>
              {ch}
            </span>
          ))}
        </div>
        <div className="splash-tag">Your lakehouse, at your fingertips</div>
        <div className="splash-bar">
          <span />
        </div>
      </div>
    </div>
  );
}

import type { ReactNode } from "react";

export type VolIconKind =
  | "volume"
  | "catalog"
  | "schema"
  | "folder"
  | "file"
  | "fileTable"
  | "fileCode"
  | "fileJson"
  | "fileImage"
  | "fileArchive"
  | "fileText"
  | "upload"
  | "download"
  | "newFolder"
  | "back"
  | "forward"
  | "up"
  | "reload"
  | "copy"
  | "cut"
  | "paste"
  | "move"
  | "trash"
  | "rename"
  | "eye"
  | "star"
  | "external"
  | "sql"
  | "chevron"
  | "check"
  | "x"
  | "edit"
  | "openLocal"
  | "link";

const paths: Record<VolIconKind, ReactNode> = {
  volume: (
    <>
      <path d="M2.5 5.5 8 2.5l5.5 3v5L8 13.5l-5.5-3z" />
      <path d="M2.5 5.5 8 8.5l5.5-3M8 8.5v5" />
    </>
  ),
  catalog: (
    <>
      <ellipse cx="8" cy="4" rx="5" ry="2" />
      <path d="M3 4v8c0 1.1 2.2 2 5 2s5-.9 5-2V4" />
      <path d="M3 8c0 1.1 2.2 2 5 2s5-.9 5-2" />
    </>
  ),
  schema: (
    <>
      <path d="M2 5.5 8 2.5l6 3-6 3z" />
      <path d="M2 8.5l6 3 6-3" />
      <path d="M2 11.5l6 3 6-3" />
    </>
  ),
  folder: <path d="M2 4.5c0-.6.4-1 1-1h3l1.5 1.5H13c.6 0 1 .4 1 1V12c0 .6-.4 1-1 1H3c-.6 0-1-.4-1-1z" />,
  file: (
    <>
      <path d="M4 2h5l3 3v9H4z" />
      <path d="M9 2v3h3" />
    </>
  ),
  fileTable: (
    <>
      <rect x="2.5" y="2.5" width="11" height="11" rx="1.5" />
      <path d="M2.5 6h11M2.5 9.5h11M6.5 6v7.5" />
    </>
  ),
  fileCode: (
    <>
      <path d="M5.5 5 2.5 8l3 3M10.5 5l3 3-3 3M9 3.5 7 12.5" />
    </>
  ),
  fileJson: (
    <>
      <path d="M5.5 3.5c-1 0-1.5.5-1.5 1.5v1.5c0 .8-.5 1.5-1.2 1.5.7 0 1.2.7 1.2 1.5V11c0 1 .5 1.5 1.5 1.5" />
      <path d="M10.5 3.5c1 0 1.5.5 1.5 1.5v1.5c0 .8.5 1.5 1.2 1.5-.7 0-1.2.7-1.2 1.5V11c0 1-.5 1.5-1.5 1.5" />
    </>
  ),
  fileImage: (
    <>
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <circle cx="5.5" cy="6.2" r="1" />
      <path d="m2.5 11.5 3.2-3 2.5 2.3 2-1.8 3.3 2.5" />
    </>
  ),
  fileArchive: (
    <>
      <rect x="2.5" y="2.5" width="11" height="11" rx="1.5" />
      <path d="M8 2.5v11M6.5 5h3M6.5 7.5h3M6.5 10h3" />
    </>
  ),
  fileText: (
    <>
      <path d="M4 2h5l3 3v9H4z" />
      <path d="M9 2v3h3M6 8h4M6 10.5h3" />
    </>
  ),
  upload: (
    <>
      <path d="M8 11V3.5M4.5 6.8 8 3.3l3.5 3.5" />
      <path d="M2.5 11.5v1.5c0 .6.4 1 1 1h9c.6 0 1-.4 1-1v-1.5" />
    </>
  ),
  download: (
    <>
      <path d="M8 3v7.5M4.5 7.2 8 10.7l3.5-3.5" />
      <path d="M2.5 11.5v1.5c0 .6.4 1 1 1h9c.6 0 1-.4 1-1v-1.5" />
    </>
  ),
  newFolder: (
    <>
      <path d="M2 4.5c0-.6.4-1 1-1h3l1.5 1.5H13c.6 0 1 .4 1 1V12c0 .6-.4 1-1 1H3c-.6 0-1-.4-1-1z" />
      <path d="M8 7v4M6 9h4" />
    </>
  ),
  back: <path d="M10.5 3.5 5.5 8l5 4.5" />,
  forward: <path d="M5.5 3.5 10.5 8l-5 4.5" />,
  up: <path d="M8 13V3.5M4 7l4-4 4 4" />,
  reload: (
    <>
      <path d="M13 8a5 5 0 1 1-1.46-3.54" />
      <path d="M13 2.5V5h-2.5" />
    </>
  ),
  copy: (
    <>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.2" />
      <path d="M10.5 5.5V3.7c0-.7-.5-1.2-1.2-1.2H3.7c-.7 0-1.2.5-1.2 1.2v5.6c0 .7.5 1.2 1.2 1.2h1.8" />
    </>
  ),
  cut: (
    <>
      <circle cx="4.5" cy="11.5" r="1.8" />
      <circle cx="11.5" cy="11.5" r="1.8" />
      <path d="M5.8 10.1 11.5 3M10.2 10.1 4.5 3" />
    </>
  ),
  paste: (
    <>
      <rect x="3.5" y="3.5" width="9" height="10.5" rx="1.2" />
      <path d="M6 3.5V2.5h4v1" />
    </>
  ),
  move: (
    <>
      <path d="M2.5 8h10M9 4.5 12.5 8 9 11.5" />
    </>
  ),
  trash: (
    <>
      <path d="M2.5 4.5h11M6 4.5V3h4v1.5" />
      <path d="M3.8 4.5 4.5 13.5h7l.7-9M6.7 7v4M9.3 7v4" />
    </>
  ),
  rename: (
    <>
      <path d="M3 12.5h10M9.8 3.2l2 2-5.6 5.6-2.4.4.4-2.4z" />
    </>
  ),
  eye: (
    <>
      <path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z" />
      <circle cx="8" cy="8" r="2" />
    </>
  ),
  star: <path d="M8 1.9l1.85 3.8 4.15.6-3 2.95.7 4.15L8 11.45 4.3 13.4l.7-4.15-3-2.95 4.15-.6z" />,
  external: (
    <>
      <path d="M9.5 2.5h4v4M13.5 2.5 7.5 8.5" />
      <path d="M12 9v3.5c0 .6-.4 1-1 1H3.5c-.6 0-1-.4-1-1V5c0-.6.4-1 1-1H7" />
    </>
  ),
  sql: (
    <>
      <ellipse cx="8" cy="4.2" rx="4.8" ry="1.8" />
      <path d="M3.2 4.2v7.6c0 1 2.1 1.8 4.8 1.8s4.8-.8 4.8-1.8V4.2" />
      <path d="M3.2 8c0 1 2.1 1.8 4.8 1.8s4.8-.8 4.8-1.8" />
    </>
  ),
  chevron: <path d="M6 4l4 4-4 4" />,
  check: <path d="M3 8.5 6.5 12 13 4.5" />,
  x: <path d="M4 4l8 8M12 4l-8 8" />,
  edit: <path d="M10.5 2.8l2.7 2.7-7.4 7.4-3.1.5.5-3.1z" />,
  openLocal: (
    <>
      <rect x="2" y="3" width="12" height="8.5" rx="1.2" />
      <path d="M5 13.5h6M8 11.5v2" />
    </>
  ),
  link: (
    <>
      <path d="M6.5 9.5 9.5 6.5" />
      <path d="M8.5 11.5 7 13a2.8 2.8 0 0 1-4-4l1.5-1.5" />
      <path d="M7.5 4.5 9 3a2.8 2.8 0 0 1 4 4l-1.5 1.5" />
    </>
  ),
};

export function VolIcon(props: { kind: VolIconKind; size?: number; className?: string }) {
  const size = props.size ?? 14;
  return (
    <svg
      className={`icon ${props.className ?? ""}`}
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[props.kind]}
    </svg>
  );
}

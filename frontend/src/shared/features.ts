export const features = [
  "D1",
  "A1",
  "A2",
  "O1",
  "O2",
  "O3",
  "X2",
  "X1",
  "A3",
  "A4",
  "D2",
  "D3",
  "D4",
  "O4",
  "X3",
  "A5",
] as const;
export type Feature = (typeof features)[number];
export function enabled(feature: Feature) {
  return typeof localStorage === "undefined" || localStorage.getItem("dbx.disabled." + feature) !== "true";
}

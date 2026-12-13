import { displayCell, type Point, type Visual } from "./explore";

const palette = [
  "#087e83",
  "#db5639",
  "#7058bd",
  "#b57914",
  "#3271ab",
  "#ba4880",
  "#478333",
  "#5e647a",
  "#963828",
  "#409daa",
  "#564691",
  "#84612a",
];

// The same raster is used for the accessible on-screen figure and PNG export.
export function drawPlot(canvas: HTMLCanvasElement, data: Point[], v: Visual, scope: string) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const groups = Array.from(new Set(data.map((p) => p.group)));
  const points = data.filter(
    (p) =>
      p.y != null &&
      Number.isFinite(p.y) &&
      (v.kind !== "scatter" || (p.x !== "" && p.x !== null && Number.isFinite(Number(p.x)))),
  );
  const cats = Array.from(new Set(points.map((p) => p.x)));
  const index = new Map(cats.map((c, i) => [c, i]));
  const values = points.map((p) => p.y!);
  const low = Math.min(0, ...values),
    high = Math.max(0, ...values);
  const min = Math.min(...cats.map(Number)),
    max = Math.max(...cats.map(Number));
  const y = (n: number) => 374 - ((n - low) / (high - low || 1)) * 250;
  const step = 800 / Math.max(1, cats.length);
  const x = (p: Point) =>
    v.kind === "scatter"
      ? 100 + (max === min ? 400 : ((Number(p.x) - min) / (max - min)) * 800)
      : 100 + (index.get(p.x)! + 0.5) * step;
  canvas.width = 1920;
  canvas.height = 980;
  ctx.scale(2, 2);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, 960, 490);
  ctx.fillStyle = "#183a43";
  ctx.font = "600 20px system-ui";
  ctx.fillText(v.title, 24, 31, 912);
  ctx.font = "13px system-ui";
  ctx.fillText(scope, 24, 55, 912);
  if (!points.length) {
    ctx.fillText("No plottable values.", 24, 100);
    return;
  }
  if (v.group >= 0)
    groups.forEach((g, i) => {
      const left = 24 + (i % 6) * 154,
        top = 74 + Math.floor(i / 6) * 22;
      ctx.fillStyle = palette[i];
      ctx.fillRect(left, top - 8, 10, 10);
      ctx.fillStyle = "#183a43";
      ctx.fillText(displayCell(g), left + 16, top + 1, 128);
    });
  ctx.textAlign = "right";
  for (let i = 0; i <= 5; i++) {
    const n = low + ((high - low || 1) * i) / 5;
    ctx.fillText(Number(n.toPrecision(5)).toString(), 90, y(n) + 4, 64);
    ctx.fillStyle = "#dce5e6";
    ctx.fillRect(100, y(n), 800, 1);
    ctx.fillStyle = "#183a43";
  }
  ctx.textAlign = "center";
  ctx.save();
  ctx.translate(16, 249);
  ctx.rotate(-Math.PI / 2);
  ctx.fillText(v.yLabel, 0, 0, 245);
  ctx.restore();
  ctx.fillText(v.xLabel, 500, 463, 800);
  if (v.kind === "scatter") {
    for (let i = 0; i <= 5; i++) {
      if (min === max && i > 0) break;
      ctx.fillText(
        Number((min + ((max - min) * i) / 5).toPrecision(5)).toString(),
        min === max ? 500 : 100 + i * 160,
        401,
        105,
      );
    }
  } else
    cats.forEach((c, i) => {
      const stride = Math.ceil(cats.length / 10);
      if (i % stride === 0) ctx.fillText(displayCell(c), 100 + (i + 0.5) * step, 401, Math.min(step * stride - 2, 105));
    });
  groups.forEach((g, j) => {
    const series = points.filter((p) => p.group === g);
    ctx.fillStyle = ctx.strokeStyle = palette[j];
    ctx.lineWidth = 2;
    if (v.kind === "line") {
      ctx.beginPath();
      series.sort((a, b) => x(a) - x(b)).forEach((p) => ctx.lineTo(x(p), y(p.y!)));
      ctx.stroke();
    }
    for (const p of series) {
      if (v.kind === "bar") {
        const width = (0.78 * step) / groups.length;
        ctx.fillRect(x(p) - 0.39 * step + j * width, y(p.y!), width * 0.95, y(0) - y(p.y!));
      } else {
        ctx.beginPath();
        ctx.arc(x(p), y(p.y!), 3.5, 0, 2 * Math.PI);
        ctx.fill();
      }
    }
  });
}

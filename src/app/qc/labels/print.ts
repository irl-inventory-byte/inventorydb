import { printThermalRoll, thermalPng } from "./thermal";

// The physical repeat distance and the driver's paper size are different on sensor-fed rolls.
export function printLayout({
  w,
  h,
  gap,
  feed,
  roll = "gap",
}: {
  w: number;
  h: number;
  gap: number;
  feed: string;
  roll?: "gap" | "continuous" | "mark";
}) {
  const quarter = feed === "90" || feed === "270";
  const height = quarter ? w : h;
  return {
    width: quarter ? h : w,
    height,
    pitch: height + gap,
    pageHeight: roll === "continuous" ? height + gap : height,
  };
}
// Only the straight 50 × 25 mm roll needs the extra trailing clearance.
export function raisedRoll(s: {w: number; h: number; feed?: string; raised?: boolean}) {
  return s.raised === true && s.w === 50 && s.h === 25 && s.feed === "0";
}

// Coordinates in mm, relative to the label centre before feed rotation.
export function artworkBox({
  w,
  h,
  left,
  top = 0,
  scale = 100,
  feed = "0",
  raised,
}: {
  w: number;
  h: number;
  left: number;
  top?: number;
  scale?: number;
  feed?: string;
  raised?: boolean;
}, thermal = false) {
  if (thermal) {
    const high = raisedRoll({ w, h, feed, raised });
    // Raise the centre 4 mm. Unlike shrinking the old layout, the compact
    // rows still use the full available width for names and timestamps.
    if (high) top = Math.max(0, top) - 4;
    // Undo print rotation so positive offsets always move right/down on paper.
    const [dx, dy] = feed === "90" ? [top, -left] : feed === "180" ? [-left, -top]
      : feed === "270" ? [-top, left] : [left, top];
    // Preserve the default 45 × 22 mm box, shrinking only if it would clip.
    const width = Math.min((w - 5) * scale / 100, w - 2 * Math.abs(dx) - 1.5);
    const height = Math.min((high ? 15.5 : h - 3) * scale / 100, h - 2 * Math.abs(dy) - 1.5);
    return { x: dx - width / 2, y: dy - height / 2, w: width, h: height };
  }
  const width = w - 2 * (1.5 + Math.abs(left));
  return { x: left - width / 2, y: -(h - 3) / 2, w: width, h: h - 3 };
}

type Paper = Parameters<typeof printLayout>[0];
export const thermalSetup = {
  w: 50, h: 25, gap: 3, left: 0, top: 0, scale: 100, feed: "0", roll: "gap",
  text: "auto", mono: true, raised: true,
} as const;

function validateCopies(copies: number[]) {
  if (!copies.length || copies.some(n => !Number.isInteger(n) || n < 1 || n > 10))
    throw Error("Invalid label count");
}

// One physical PDF page per copy. Browser HTML headers, margins and page
// fragmentation cannot become part of the label. No artwork means a blank feed.
export async function stickerPdf(
  setup: Paper,
  copies: number[],
  render?: (index: number) => Promise<Uint8Array>,
) {
  validateCopies(copies);
  const { PDFDocument, PrintScaling, Duplex } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  const prefs = doc.catalog.getOrCreateViewerPreferences();
  prefs.setPrintScaling(PrintScaling.None);
  prefs.setPickTrayByPDFSize(true);
  prefs.setDuplex(Duplex.Simplex);
  prefs.setNumCopies(1);
  const { width, height, pageHeight } = printLayout(setup);
  const pt = 72 / 25.4;
  for (let i = 0; i < copies.length; i++) {
    const artwork = render ? await doc.embedPng(await render(i)) : null;
    // Release the uncompressed pixels before rendering the next rig in a bulk run.
    await artwork?.embed();
    for (let n = 0; n < copies[i]; n++) {
      const page = doc.addPage([width * pt, pageHeight * pt]);
      if (artwork)
        page.drawImage(artwork, {
          x: 0,
          y: (pageHeight - height) * pt,
          width: width * pt,
          height: height * pt,
        });
    }
  }
  return doc.save();
}

async function labelRenderer(setup: Paper, count: number) {
  const sources = Array.from(
    document.querySelectorAll<SVGSVGElement>(".qh-sheet .qh-sticker"),
  );
  if (!sources.length || sources.length !== count)
    throw Error("No labels");
  // SVG images cannot load external resources when drawn to a canvas.
  // Inline the app's own logo, preserving the preview's measured text and rotation.
  const response = await fetch("/Instawork.svg");
  if (!response.ok) throw Error("Label logo unavailable");
  const logo = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(await response.text())}`;
  const { width, height } = printLayout(setup);
  const canvas = document.createElement("canvas");
  // 16 pixels/mm is exactly twice the common 203.2 dpi thermal dot grid.
  canvas.width = Math.round(width * 16);
  canvas.height = Math.round(height * 16);
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw Error("Canvas unavailable");
  return async (i: number) => {
    const svg = sources[i].cloneNode(true) as SVGSVGElement;
    svg.setAttribute("width", String(canvas.width));
    svg.setAttribute("height", String(canvas.height));
    svg.querySelector("image")?.setAttribute("href", logo);
    const image = new Image();
    const xml = new XMLSerializer().serializeToString(svg);
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`;
    await image.decode();
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(Error("Cannot render label"))),
        "image/png",
      ),
    );
  };
}

export async function saveThermalImage(index: number, count: number, ic: string, setup: Paper) {
  const sheet = printLayout(setup);
  const render = await labelRenderer(setup, count);
  const png = await thermalPng(await render(index), sheet);
  const id = /^(?:\d{1,8}|TEST)$/.test(ic) ? `IC-${ic}` : "QC-label";
  downloadFile(URL.createObjectURL(png), `${id}-${sheet.width}x${sheet.height}mm.png`);
}

export async function printRun(
  setup: Paper,
  copies: number[],
  download = false,
  thermal = false,
  onlyIndex?: number,
) {
  validateCopies(copies);
  if (thermal && setup.roll !== "gap") throw Error("Thermal roll requires gap sensing");
  const render = await labelRenderer(setup, copies.length);
  // Keep the same orientation and print path for one sticker and a whole roll.
  // A PDF viewer can independently rotate or tile the batch.
  if (thermal && !download) {
    const sheet = printLayout(setup);
    if (onlyIndex !== undefined && (!Number.isInteger(onlyIndex) || onlyIndex < 0 || onlyIndex >= copies.length))
      throw Error("Invalid sticker selection");
    await printThermalRoll(onlyIndex === undefined ? copies : [1],
      async i => thermalPng(await render(onlyIndex ?? i), sheet), sheet);
    return "print";
  }
  const bytes = await stickerPdf(setup, copies, async i =>
    new Uint8Array(await (await render(i)).arrayBuffer()));
  return outputPdf(bytes, "QC-labels.pdf", download);
}

// Browser printing has no hardware FEED command. Request a single blank page.
export async function feedSticker(setup: Paper) {
  return outputPdf(await stickerPdf(setup, [1]), "Blank-sticker.pdf", false);
}

function downloadFile(url: string, name: string) {
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

async function outputPdf(bytes: Uint8Array, name: string, download: boolean) {
  const url = URL.createObjectURL(
    new Blob([new Uint8Array(bytes)], { type: "application/pdf" }),
  );
  if (download || navigator.pdfViewerEnabled === false) {
    downloadFile(url, name);
    return "downloaded";
  }
  const frame = document.createElement("iframe");
  frame.style.cssText =
    "position:fixed;left:-10000px;top:0;width:800px;height:600px;border:0";
  frame.title = name;
  const cleanup = () => {
    frame.remove();
    URL.revokeObjectURL(url);
  };
  await new Promise<void>((resolve, reject) => {
    const fail = () => {
      window.clearTimeout(timer);
      cleanup();
      reject(Error("Unable to open PDF viewer"));
    };
    const timer = window.setTimeout(fail, 20000);
    frame.onerror = fail;
    frame.onload = () => {
      window.clearTimeout(timer);
      frame.onload = null;
      try {
        const win = frame.contentWindow!;
        win.focus();
        win.print();
        window.setTimeout(cleanup, 300000);
        resolve();
      } catch {
        fail();
      }
    };
    frame.src = url;
    document.body.append(frame);
  });
  return "print";
}

export const stickerStyles = `.qh-vars{--ink:#141c2e;--soft:#536079;--line:#d6dce6;--edge:#aeb8c8;--wash:#f3f5f9;--card:#fdfdfe;--y:#ffce1f;--g:#137a45;--r:#c5222c;--b:#2356cc;font-family:Geist,"IBM Plex Sans",sans-serif;color:var(--ink);font-size:14px;line-height:1.4;font-variant-numeric:tabular-nums}
.im-qc:is(.qh-badge,.act){background:var(--y);color:var(--ink);border-color:var(--y)}
.qc-im:is(.qh-badge,.act){background:var(--g);color:#fbfdfc;border-color:var(--g)}
.qc-hw:is(.qh-badge,.act){background:var(--r);color:#fffafa;border-color:var(--r)}
.hw-qc:is(.qh-badge,.act){background:var(--b);color:#fafcff;border-color:var(--b)}
.mono:is(.qh-badge){background:#0b0d12;color:#fdfdfd}
`;

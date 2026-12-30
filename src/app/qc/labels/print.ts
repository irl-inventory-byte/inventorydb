// A dedicated print document keeps the app shell, its zoom, and dialog out of the print job.
export function printLayout({
  w,
  h,
  gap,
  feed,
}: {
  w: number;
  h: number;
  gap: number;
  feed: string;
}) {
  const quarter = feed === "90" || feed === "270";
  return {
    width: quarter ? h : w,
    height: quarter ? w : h,
    pitch: (quarter ? w : h) + gap,
  };
}
// Coordinates in mm, relative to the label centre before feed rotation.
export function artworkBox({
  w,
  h,
  left,
}: {
  w: number;
  h: number;
  left: number;
}) {
  const width = w - 3 - 2 * Math.abs(left);
  return { x: left - width / 2, y: -(h - 3) / 2, w: width, h: h - 3 };
}

export function pageStyles({
  width,
  height,
  pitch,
}: ReturnType<typeof printLayout>) {
  return `@page { size:${width}mm ${pitch}mm; margin:0 }
  *{margin:0;padding:0;box-sizing:border-box;print-color-adjust:exact;-webkit-print-color-adjust:exact}
  section{width:${width}mm;height:${height}mm;break-inside:avoid;overflow:hidden}
  section+section{break-before:page}
  .qh-sticker{display:block;width:100%;height:100%}`;
}

export async function printRun(
  setup: { w: number; h: number; gap: number; feed: string; left: number },
  copies: number[],
) {
  const sources = Array.from(
    document.querySelectorAll<SVGSVGElement>(".qh-sheet .qh-sticker"),
  );
  if (!sources.length || sources.length !== copies.length)
    throw Error("No labels");
  const frame = document.createElement("iframe");
  frame.style.cssText =
    "position:fixed;width:1px;height:1px;left:-100px;top:0;border:0";
  frame.title = "Print labels";
  document.body.append(frame);
  const doc = frame.contentDocument!,
    win = frame.contentWindow!;
  const style = doc.createElement("style");
  style.textContent = pageStyles(printLayout(setup));
  doc.head.append(style);
  let timeout: number | undefined;
  try {
    const images: Promise<void>[] = [];
    sources.forEach((node, i) => {
      for (let n = 0; n < copies[i]; n++) {
        const page = doc.createElement("section");
        const artwork = doc.importNode(node, true);
        const logo = artwork.querySelector("image");
        if (logo)
          images.push(
            new Promise<void>((resolve, reject) => {
              logo.addEventListener("load", () => resolve(), { once: true });
              logo.addEventListener(
                "error",
                () => reject(new Error("Label logo unavailable")),
                { once: true },
              );
            }),
          );
        page.append(artwork);
        doc.body.append(page);
      }
    });
    await Promise.race([
      Promise.all([...images, doc.fonts.ready]),
      new Promise<never>((_, reject) => {
        timeout = window.setTimeout(
          () => reject(new Error("Print assets timed out")),
          15000,
        );
      }),
    ]);
    win.addEventListener(
      "afterprint",
      () => setTimeout(() => frame.remove(), 500),
      { once: true },
    );
    win.focus();
    win.print();
    setTimeout(() => frame.remove(), 300000);
  } catch (error) {
    frame.remove();
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
}

export const stickerStyles = `.qh-vars{--ink:#141c2e;--soft:#536079;--line:#d6dce6;--edge:#aeb8c8;--wash:#f3f5f9;--card:#fdfdfe;--y:#ffce1f;--g:#137a45;--r:#c5222c;--b:#2356cc;font-family:Geist,"IBM Plex Sans",sans-serif;color:var(--ink);font-size:14px;line-height:1.4;font-variant-numeric:tabular-nums}
.im-qc:is(.qh-badge,.act){background:var(--y);color:var(--ink);border-color:var(--y)}
.qc-im:is(.qh-badge,.act){background:var(--g);color:#fbfdfc;border-color:var(--g)}
.qc-hw:is(.qh-badge,.act){background:var(--r);color:#fffafa;border-color:var(--r)}
.hw-qc:is(.qh-badge,.act){background:var(--b);color:#fafcff;border-color:var(--b)}
.mono:is(.qh-badge){background:#0b0d12;color:#fdfdfd}
`;

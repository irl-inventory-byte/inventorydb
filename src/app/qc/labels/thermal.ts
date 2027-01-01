type Sheet = { width: number; height: number };
const standard: Sheet = { width: 50, height: 25 };

function checkSheet({ width, height }: Sheet) {
  if (![width, height].every(n => Number.isFinite(n) && n >= 20 && n <= 100))
    throw Error("Invalid thermal paper size");
}

// Declare the die-cut size, not a generic landscape orientation or a whole
// strip. Each copy starts a new page; the sensor advances the liner gap.
const printCss = ({ width, height }: Sheet) => `
  @page { size: ${width}mm ${height}mm; margin: 0; page-orientation: upright; }
  html, body { margin: 0; padding: 0; background: white; }
  body { display: block; }
  /* A driver can report its full print head width rather than the loaded
     stock width. Anchor the sheet at zero; centre artwork within it only. */
  /* Allow for browser rounding at page boundaries. The last 0.5 mm is
     inside the white safety margin; the image itself stays at actual size. */
  section {
    width: ${width}mm; max-width: 100%; margin: 0; height: ${height - 0.5}mm; overflow: hidden;
    display: block; break-inside: avoid; position: relative;
  }
  section + section { break-before: page; page-break-before: always; }
  img {
    position: absolute; left: 0; top: ${height / 2}mm; transform: translateY(-50%); display: block;
    width: 100%; height: auto; aspect-ratio: ${width / height} / 1;
  }
`;

export async function printThermalRoll(
  copies: number[],
  render: (index: number) => Promise<Blob>,
  sheet: Sheet = standard,
) {
  checkSheet(sheet);
  const frame = document.createElement("iframe");
  frame.title = "Thermal labels";
  frame.style.cssText = `position:fixed;left:-10000px;top:0;width:${sheet.width}mm;height:${sheet.height}mm;border:0`;
  document.body.append(frame);
  const urls: string[] = [];
  let timeout: number | undefined;
  const cleanup = () => {
    window.clearTimeout(timeout);
    frame.remove();
    urls.splice(0).forEach(url => URL.revokeObjectURL(url));
  };
  try {
    const win = frame.contentWindow;
    if (!win) throw Error("Print frame unavailable");
    const doc = win.document;
    // A blank title can fall back to the parent page title in the print header.
    doc.title = "\u200B";
    const style = doc.createElement("style");
    style.textContent = printCss(sheet);
    doc.head.append(style);
    // Only local pixel data enters this document, never names or remarks as HTML.
    for (const [index, count] of copies.entries()) {
      const url = URL.createObjectURL(await render(index));
      urls.push(url);
      for (let n = 0; n < count; n++) {
        const page = doc.createElement("section");
        const image = doc.createElement("img");
        image.src = url;
        page.append(image);
        doc.body.append(page);
        await image.decode();
      }
    }
    win.addEventListener("afterprint", cleanup, { once: true });
    timeout = window.setTimeout(cleanup, 300_000);
    win.focus();
    win.print();
  } catch (error) {
    cleanup();
    throw error;
  }
}

// The canvas encoder normally tags a PNG as 96 dpi, which makes an 800px
// image over 21 cm wide in a label editor. Replace its resolution with
// 16,000 pixels per metre (16 px/mm) without changing the image data.
export async function thermalPng(image: Blob, sheet: Sheet = standard) {
  checkSheet(sheet);
  const bytes = new Uint8Array(await image.arrayBuffer());
  const view = new DataView(bytes.buffer);
  if (bytes.length < 33 || view.getUint32(0) !== 0x89504e47 ||
      view.getUint32(16) !== Math.round(sheet.width * 16) ||
      view.getUint32(20) !== Math.round(sheet.height * 16))
    throw Error(`Expected a ${sheet.width} × ${sheet.height} mm label image`);

  // Fixed PNG pHYs chunk: length, type, X and Y density, metre unit, CRC32.
  const density = new Uint8Array([
    0, 0, 0, 9, 112, 72, 89, 115, 0, 0, 62, 128, 0, 0, 62, 128, 1, 25, 255, 140, 162,
  ]);
  // Replace pHYs and discard conflicting EXIF resolution/orientation tags.
  const parts: BlobPart[] = [bytes.subarray(0, 33), density];
  let pixels = false;
  for (let offset = 33; offset + 12 <= bytes.length;) {
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    const next = offset + 12 + view.getUint32(offset);
    if (next > bytes.length) break;
    if (type !== "pHYs" && type !== "eXIf") parts.push(bytes.subarray(offset, next));
    if (type === "IDAT") pixels = true;
    if (type === "IEND" && pixels) return new Blob(parts, { type: "image/png" });
    offset = next;
  }
  throw Error("Incomplete label image");
}

import { readFileSync } from "node:fs";
import path from "node:path";
import { PDFDocument, rgb, type PDFEmbeddedPage, type PDFPage } from "pdf-lib";

/**
 * Fills the FO bag authorization letter (user's revised sample, 2026-12-23): English page 1, Kannada
 * page 2. The template's sample values are covered and replaced. Each page is drawn from two slices of
 * the template (everything above the item lines, and everything below them) so the item list can be
 * any length. Text is shaped with HarfBuzz and drawn as outlines (Noto Sans / Noto Sans Kannada in
 * assets/fonts), because pdf-lib's own fonts cannot join Kannada letters.
 * Positions are PDF points from the top of the A4 page, measured from the template.
 */
export type BagAuthorization = {
  issueDate: string; // e.g. "2 Dec 2026"
  reference: string; // receipt batch id
  foName: string;
  city: string;
  validFrom: string;
  validThrough: string;
  /** One group per item type, e.g. { type: "power_bank", ids: ["Power Bank - 2015"] }. */
  items: { type: string; ids: string[] }[];
  note: string;
  /** Page 2 values in Kannada (FO name, city, dates, note); any missing value falls back to the English one. */
  kannada?: Partial<Record<Key | "note", string>> | null;
};

type Key = "issueDate" | "reference" | "foName" | "city" | "validFrom" | "validThrough";
/** One filled line: label + value pieces at fixed x positions, on the template's baseline. */
type Row = { baseline: number; size: number; parts: { x: number; label: string; key: Key }[] };
type Layout = {
  rows: Row[];
  /** Template is kept down to here (just under the "Bag contents…" heading). */
  cutA: number;
  /** Baseline of the first item line. */
  itemsBaseline: number;
  /** Rest of the letter: template from cutB to endB, placed `gap` below the last item line's baseline. */
  cutB: number;
  endB: number;
  gap: number;
  label: Record<string, string>;
  noteLabel: string;
  none: string;
};

const LABEL_EN: Record<string, string> = { rig: "Rig", mobile: "Mobile", power_bank: "Power bank", sd_card: "SD card" };
const LABEL_KN: Record<string, string> = { rig: "ರಿಗ್", mobile: "ಮೊಬೈಲ್", power_bank: "ಪವರ್ ಬ್ಯಾಂಕ್", sd_card: "ಎಸ್‌ಡಿ ಕಾರ್ಡ್" };

const LAYOUTS: Layout[] = [
  {
    rows: [
      { baseline: 163.9, size: 9.5, parts: [{ x: 54, label: "Date of issue:", key: "issueDate" }, { x: 238.8, label: "Reference no.:", key: "reference" }] },
      { baseline: 256.7, size: 10.5, parts: [{ x: 54, label: "Field Officer’s full name:", key: "foName" }] },
      { baseline: 280.5, size: 10.5, parts: [{ x: 54, label: "City / work area:", key: "city" }] },
      { baseline: 304.3, size: 10.5, parts: [{ x: 54, label: "Valid from:", key: "validFrom" }, { x: 260.1, label: "Valid through:", key: "validThrough" }] },
    ],
    cutA: 332,
    itemsBaseline: 345.9,
    cutB: 372,
    endB: 545,
    gap: 10.4, // template: last item baseline 361.6, cut at 372
    label: { ...LABEL_EN, other: "Other item" },
    noteLabel: "Note:",
    none: "None",
  },
  {
    rows: [
      { baseline: 184.0, size: 9.5, parts: [{ x: 54, label: "ನೀಡಿದ ದಿನಾಂಕ:", key: "issueDate" }, { x: 234.8, label: "ಉಲ್ಲೇಖ ಸಂಖ್ಯೆ:", key: "reference" }] },
      { baseline: 292.6, size: 10.5, parts: [{ x: 54, label: "ಕ್ಷೇತ್ರ ಅಧಿಕಾರಿಯ ಪೂರ್ಣ ಹೆಸರು:", key: "foName" }] },
      { baseline: 316.4, size: 10.5, parts: [{ x: 54, label: "ಕಾರ್ಯಕ್ಷೇತ್ರ / ನಗರ:", key: "city" }] },
      { baseline: 340.1, size: 10.5, parts: [{ x: 54, label: "ಮಾನ್ಯತೆಯ ಆರಂಭದ ದಿನಾಂಕ:", key: "validFrom" }, { x: 291.9, label: "ಕೊನೆಯ ದಿನಾಂಕ:", key: "validThrough" }] },
    ],
    cutA: 368,
    itemsBaseline: 381.8,
    cutB: 408,
    endB: 610,
    gap: 10.5, // template: last item baseline 397.5, cut at 408
    label: { ...LABEL_KN, other: "ಇತರ ವಸ್ತು" },
    noteLabel: "ಟಿಪ್ಪಣಿ:",
    none: "ಇಲ್ಲ",
  },
];

const LINE = 15.72; // line spacing of the template's body text
const LEFT = 54;
const RIGHT = 540;
const PAGE_BOTTOM = 800;
const INK = rgb(0, 0, 0);

// ---- text shaping ------------------------------------------------------------------------------

type HB = typeof import("harfbuzzjs");
type ShapeFont = { font: InstanceType<HB["Font"]>; upem: number; has: Set<number> };
let fontsPromise: Promise<{ hb: HB; latin: ShapeFont; kannada: ShapeFont }> | null = null;

function loadFonts() {
  fontsPromise ??= (async () => {
    const hb = await import("harfbuzzjs");
    const load = (file: string): ShapeFont => {
      const face = new hb.Face(new hb.Blob(readFileSync(path.join(process.cwd(), "assets", "fonts", file))));
      return { font: new hb.Font(face), upem: face.upem, has: new Set(face.collectUnicodes()) };
    };
    return { hb, latin: load("NotoSans-Regular.ttf"), kannada: load("NotoSansKannada-Regular.ttf") };
  })().catch((error) => {
    fontsPromise = null;
    throw error;
  });
  return fontsPromise;
}

type Fonts = Awaited<ReturnType<typeof loadFonts>>;
type Glyph = { path: string; x: number; y: number };

const isKannada = (cp: number) => (cp >= 0x0c80 && cp <= 0x0cff) || cp === 0x200c || cp === 0x200d;

/** Splits text into runs per font (Kannada letters vs everything else) and shapes each run. */
function shapeLine(f: Fonts, text: string, size: number): { glyphs: Glyph[]; width: number } {
  const runs: { font: ShapeFont; text: string }[] = [];
  for (const ch of text.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"')) {
    const cp = ch.codePointAt(0)!;
    const font = isKannada(cp) || (ch === " " && runs.at(-1)?.font === f.kannada) ? f.kannada : f.latin;
    const safe = font.has.has(cp) ? ch : "?";
    const last = runs.at(-1);
    if (last && last.font === font) last.text += safe;
    else runs.push({ font, text: safe });
  }
  const glyphs: Glyph[] = [];
  let x = 0;
  for (const run of runs) {
    const buf = new f.hb.Buffer();
    buf.addText(run.text);
    buf.guessSegmentProperties();
    f.hb.shape(run.font.font, buf);
    const s = size / run.font.upem;
    for (const g of buf.getGlyphInfosAndPositions()) {
      // HarfBuzz paths are y-up; pdf-lib's SVG paths are y-down, so flip every y value.
      const p = run.font.font
        .glyphToPath(g.codepoint)
        .replace(/([MLQCZ])([^MLQCZ]*)/g, (_, c: string, nums: string) =>
          `${c}${nums.split(/[ ,]/).filter(Boolean).map((n, i) => (i % 2 ? String(-Number(n) * s) : String(Number(n) * s))).join(" ")} `,
        );
      if (p.trim()) glyphs.push({ path: p, x: x + (g.xOffset ?? 0) * s, y: (g.yOffset ?? 0) * s });
      x += (g.xAdvance ?? 0) * s;
    }
  }
  return { glyphs, width: x };
}

function drawLine(f: Fonts, page: PDFPage, text: string, x: number, baselineTop: number, size: number) {
  const baseline = page.getHeight() - baselineTop;
  for (const g of shapeLine(f, text, size).glyphs) {
    page.drawSvgPath(g.path, { x: x + g.x, y: baseline + g.y, color: INK, borderWidth: 0 });
  }
}

function wrap(f: Fonts, text: string, width: number, size: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (!line || shapeLine(f, next, size).width <= width) line = next;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

// ---- letter ------------------------------------------------------------------------------------

export async function fillBagAuthorization(template: Uint8Array, data: BagAuthorization): Promise<Uint8Array> {
  const f = await loadFonts();
  const src = await PDFDocument.load(template);
  const doc = await PDFDocument.create();
  const [w, h] = [src.getPage(0).getWidth(), src.getPage(0).getHeight()];
  const short = (id: string) => id.replace(/^power\s*bank\s*-\s*/i, "");

  for (let i = 0; i < 2; i++) {
    const L = LAYOUTS[i];
    const srcPage = src.getPage(i);
    const [top, rest]: PDFEmbeddedPage[] = await doc.embedPages(
      [srcPage, srcPage],
      [
        { left: 0, right: w, top: h, bottom: h - L.cutA },
        { left: 0, right: w, top: h - L.cutB, bottom: h - L.endB },
      ],
    );
    let page = doc.addPage([w, h]);
    page.drawPage(top, { x: 0, y: h - L.cutA });

    for (const row of L.rows) {
      for (const part of row.parts) {
        const value = (i === 1 && data.kannada?.[part.key]) || data[part.key] || "";
        drawLine(f, page, `${part.label} ${value}`, part.x, row.baseline, row.size);
      }
    }

    const note = (i === 1 && data.kannada?.note) || data.note;
    const lines = [
      ...data.items
        .filter((g) => g.ids.length)
        .map((g) => `${L.label[g.type] ?? L.label.other} (${g.ids.length}): ${g.ids.map(short).join(", ")}`),
      `${L.noteLabel} ${note.trim() || L.none}`,
    ].flatMap((l) => wrap(f, l, RIGHT - LEFT, 10.5));

    let y = L.itemsBaseline;
    for (const line of lines) {
      if (y > PAGE_BOTTOM) {
        page = doc.addPage([w, h]);
        y = 70;
      }
      drawLine(f, page, line, LEFT, y, 10.5);
      y += LINE;
    }
    const restTop = y - LINE + L.gap;
    if (restTop + (L.endB - L.cutB) > PAGE_BOTTOM) {
      page = doc.addPage([w, h]);
      page.drawPage(rest, { x: 0, y: h - 60 - (L.endB - L.cutB) });
    } else {
      page.drawPage(rest, { x: 0, y: h - restTop - (L.endB - L.cutB) });
    }
  }
  return doc.save();
}

/** "2 Dec 2026" in IST, `addDays` later. */
export function istDayLabel(iso: string, addDays = 0): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  return new Date(t + addDays * 86_400_000).toLocaleDateString("en-GB", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" });
}

/** "23 ಡಿಸೆಂಬರ್ 2026" in IST, `addDays` later (the Kannada page). */
export function istDayLabelKannada(iso: string, addDays = 0): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const parts = new Intl.DateTimeFormat("kn-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "long", year: "numeric" }).formatToParts(
    new Date(t + addDays * 86_400_000),
  );
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("day")} ${get("month")} ${get("year")}`;
}

/** Letter values for one receipt: valid from the receipt day through 3 days later. */
export function bagAuthorizationFromReceipt(r: {
  batchId: string;
  occurredAt: string;
  toName: string;
  city: string;
  note: string;
  /** FO name, city and note in Kannada (null when translation failed). */
  kannada?: { name: string; city: string; note: string } | null;
  items: { itemId: string; itemType: string }[];
}): BagAuthorization {
  const order = ["rig", "mobile", "power_bank", "sd_card"];
  const groups = new Map<string, string[]>();
  for (const it of r.items) {
    const type = order.includes(it.itemType || "sd_card") ? it.itemType || "sd_card" : "other";
    groups.set(type, [...(groups.get(type) ?? []), it.itemId]);
  }
  return {
    issueDate: istDayLabel(r.occurredAt),
    reference: r.batchId,
    foName: r.toName,
    city: r.city,
    validFrom: istDayLabel(r.occurredAt),
    validThrough: istDayLabel(r.occurredAt, 3),
    items: [...order, "other"].filter((t) => groups.has(t)).map((type) => ({ type, ids: groups.get(type)! })),
    note: r.note,
    kannada: {
      issueDate: istDayLabelKannada(r.occurredAt),
      validFrom: istDayLabelKannada(r.occurredAt),
      validThrough: istDayLabelKannada(r.occurredAt, 3),
      foName: r.kannada?.name,
      city: r.kannada?.city,
      note: r.kannada?.note,
    },
  };
}

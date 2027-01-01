import { useLayoutEffect, useRef } from "react";
import type { Cycle } from "./model";
import { artworkBox, printLayout, raisedRoll } from "./print";

const colors: Record<Cycle, string> = {
  "im-qc": "#ffce1f",
  "qc-im": "#137a45",
  "qc-hw": "#c5222c",
  "hw-qc": "#2356cc",
};

// The print dialog is initially hidden, so SVG layout can report zero width.
// Use the same font on a detached canvas when that happens. Keep the complete
// value in the DOM and in the cloned artwork, including long names and cities.
let measureContext: CanvasRenderingContext2D | null = null;
function Line({
  text, x, y, width, size, anchor = "start", fill = "black",
}: {
  text: string;
  x: number;
  y: number;
  width: number;
  size: number;
  anchor?: "start" | "end" | "middle";
  fill?: string;
}) {
  const ref = useRef<SVGTextElement>(null);
  // Conservative fallback for non-browser rendering or a missing canvas.
  const estimate = Array.from(text).reduce((n, c) => n + (/[MW@%]|[^\x20-\x7e]/.test(c) ? 1.1 : /[ .,:il]/.test(c) ? 0.4 : 0.8), 0);
  const initial = Math.min(size, width / Math.max(1, estimate));
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node?.getComputedTextLength) return;
    node.setAttribute("font-size", String(size));
    let measured = node.getComputedTextLength();
    if (!(measured > 0)) {
      measureContext ??= document.createElement("canvas").getContext("2d");
      if (measureContext?.measureText) {
        measureContext.font = `700 ${size}px Arial, sans-serif`;
        measured = measureContext.measureText(text).width;
      }
    }
    const fit = measured > 0 ? Math.min(size, (size * width * 0.97) / measured) : initial;
    node.setAttribute("font-size", String(fit));
  }, [text, width, size, initial]);
  return (
    <text ref={ref} x={x} y={y} fontSize={initial} fill={fill} textAnchor={anchor}>
      {text}
    </text>
  );
}

// Prefer two balanced lines over tiny text. Never discard part of a value.
function Value({ text, x, y, width, height, size, limit, centered = false }: {
  text: string; x: number; y: number; width: number; height: number;
  size: number; limit: number; centered?: boolean;
}) {
  const chars = Array.from(text);
  const lines = [text];
  if (chars.length > limit) {
    const mid = Math.ceil(chars.length / 2);
    let split = mid;
    for (let i = 0; i <= chars.length / 6; i++) {
      if (chars[mid - i] === " ") { split = mid - i; break; }
      if (chars[mid + i] === " ") { split = mid + i; break; }
    }
    lines.splice(0, 1, chars.slice(0, split).join(""), chars.slice(split).join(""));
  }
  const row = height / lines.length;
  const font = Math.min(size, row * 0.9);
  return lines.map((line, index) => (
    <Line key={index} text={line} x={x} y={y + row * (index + 0.5) + font * 0.34}
      width={width} size={font} anchor={centered ? "middle" : "start"} />
  ));
}

export function LabelArtwork({
  setup,
  thermal = false,
  ic,
  cycle,
  badge,
  sender,
  city,
  reason,
  stamp,
}: {
  thermal?: boolean;
  setup: {
    w: number;
    h: number;
    left: number;
    top?: number;
    scale?: number;
    raised?: boolean;
    gap: number;
    feed: string;
    mono: boolean;
    text: string;
  };
  ic: string;
  cycle: Cycle;
  badge: string;
  sender: string;
  city: string;
  reason: string;
  stamp: string;
}) {
  const { width, height } = printLayout(setup);
  const { x, y, w, h } = artworkBox(setup, thermal);
  const tall = setup.h > setup.w;
  const high = thermal && raisedRoll(setup);
  const k = setup.text === "auto" ? 1 : Number(setup.text);
  const [date, clock] = stamp.split(", ");
  const badgeFill = setup.mono ? "black" : colors[cycle];
  const ink = cycle === "im-qc" && !setup.mono ? "black" : "white";
  const mid = tall ? 110 : 358;
  const badgeY = tall ? 292 : high ? (reason ? 77 : 84) : reason ? 101 : 117;
  const badgeH = tall ? 56 : high ? (reason ? 32 : 42) : reason ? 38 : 49;
  const footerY = high ? 160 : 209;
  const viewBox = high ? "-10 -1 490 169" : tall
    ? (thermal ? "-10 -14 240 498" : "0 0 220 470")
    : (thermal ? "-14 -10 498 240" : "0 0 470 220");
  const logo = (
    <image
      href="/Instawork.svg"
      style={setup.mono ? { filter: "brightness(0)" } : undefined}
      width={170}
      height={27}
      x={tall ? 25 : 6}
      y={tall ? 6 : high ? 7 : 13}
      preserveAspectRatio="xMidYMid meet"
    />
  );
  return (
    <svg
      className="qh-sticker"
      role="img"
      aria-label={`Label: ${ic}, ${badge}, ${sender}, ${city}, ${reason} ${stamp} IST`}
      viewBox={`0 0 ${width * 10} ${height * 10}`}
      width="100%"
      preserveAspectRatio="xMidYMid meet"
      fontFamily="Arial, sans-serif"
      fontWeight="700"
    >
      <g
        transform={`translate(${width * 5} ${height * 5}) rotate(${setup.feed})`}
      >
        <svg
          x={x * 10}
          y={y * 10}
          width={w * 10}
          height={h * 10}
          viewBox={viewBox}
          preserveAspectRatio="xMidYMid meet"
        >
          {logo}
          <Line
            text={ic}
            x={tall ? 110 : 464}
            y={tall ? 108 : high ? 34 : 44}
            anchor={tall ? "middle" : "end"}
            size={(high ? 41 : 48) * k}
            width={tall ? 216 : 278}
          />
          <path
            d={tall ? "M1 137H219" : high ? "M6 42H464" : "M6 56H464"}
            stroke="black"
            strokeWidth={3}
          />
          <Value text={sender} x={tall ? 110 : 6} y={tall ? 143 : high ? 44 : 60}
            width={tall ? 210 : 458} height={tall ? 57 : high ? badgeY - 46 : reason ? 39 : 54}
            size={(high ? 30 : 33) * k} limit={tall ? 15 : 29} centered={tall} />
          <Value text={city} x={tall ? 110 : 6} y={tall ? 202 : badgeY}
            width={tall ? 210 : 228} height={tall ? 42 : badgeH}
            size={28 * k} limit={16} centered={tall} />
          {!!reason && <Value text={reason} x={tall ? 110 : 6} y={tall ? 245 : high ? 110 : 141}
            width={tall ? 210 : 458} height={tall ? 43 : high ? 23 : 33} size={22 * k}
            limit={tall ? 16 : 38} centered={tall} />}
          <rect x={mid - 106} y={badgeY} rx={5} width={212} height={badgeH} fill={badgeFill} />
          <Line text={badge} x={mid} y={badgeY + badgeH / 2 + 8 * k}
            size={25 * k} width={194} fill={ink} anchor="middle" />
          <path
            d={tall ? "M1 368H219" : high ? "M6 134H464" : "M6 177H464"}
            stroke="black"
            strokeWidth={2}
            strokeDasharray="6 4"
          />
          <Line
            text="PRINTED ON"
            x={tall ? 110 : 6}
            y={tall ? 395 : footerY}
            size={18}
            width={112}
            anchor={tall ? "middle" : "start"}
          />
          {tall ? (
            <>
              <Line
                text={date}
                x={110}
                y={428}
                size={23}
                width={214}
                anchor="middle"
              />
              <Line
                text={`${clock} IST`}
                x={110}
                y={461}
                size={23}
                width={214}
                anchor="middle"
              />
            </>
          ) : (
            <Line
              text={`${stamp} IST`}
              x={464}
              y={footerY}
              size={24}
              width={332}
              anchor="end"
            />
          )}
        </svg>
      </g>
    </svg>
  );
}

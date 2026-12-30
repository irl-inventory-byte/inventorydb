import { useLayoutEffect, useRef } from "react";
import type { Cycle } from "./model";
import { artworkBox, printLayout } from "./print";

const colors: Record<Cycle, string> = {
  "im-qc": "#ffce1f",
  "qc-im": "#137a45",
  "qc-hw": "#c5222c",
  "hw-qc": "#2356cc",
};

// Fit a single line by reducing font size, never by squeezing or skewing glyphs.
// Only free text can be shortened. Codes, status and times always print in full.
function Line({
  text,
  x,
  y,
  width,
  size,
  anchor = "start",
  shorten = false,
  fill = "black",
}: {
  text: string;
  x: number;
  y: number;
  width: number;
  size: number;
  anchor?: "start" | "end" | "middle";
  shorten?: boolean;
  fill?: string;
}) {
  const ref = useRef<SVGTextElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node?.getComputedTextLength) return;
    node.textContent = text;
    node.setAttribute("font-size", String(size));
    const measured = node.getComputedTextLength();
    if (measured <= width) return;
    const fit = (size * width) / measured;
    if (!shorten || fit >= 19) {
      node.setAttribute("font-size", String(fit));
      return;
    }
    node.setAttribute("font-size", "19");
    const chars = Array.from(text);
    let lo = 0,
      hi = chars.length;
    while (lo < hi) {
      const n = Math.ceil((lo + hi) / 2);
      node.textContent = chars.slice(0, n).join("") + "…";
      if (node.getComputedTextLength() <= width) lo = n;
      else hi = n - 1;
    }
    node.textContent = chars.slice(0, lo).join("").trimEnd() + "…";
  }, [text, width, size, shorten]);
  return (
    <text ref={ref} x={x} y={y} fontSize={size} fill={fill} textAnchor={anchor}>
      {text}
    </text>
  );
}

export function LabelArtwork({
  setup,
  ic,
  cycle,
  badge,
  sender,
  city,
  reason,
  stamp,
}: {
  setup: {
    w: number;
    h: number;
    left: number;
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
  const { x, y, w, h } = artworkBox(setup);
  const tall = setup.h > setup.w;
  const k = setup.text === "auto" ? 1 : Number(setup.text);
  const [date, clock] = stamp.split(", ");
  const badgeFill = setup.mono ? "black" : colors[cycle];
  const ink = cycle === "im-qc" && !setup.mono ? "black" : "white";
  const mid = tall ? 110 : 366;
  const baseline = tall ? 210 : reason ? 110 : 122;
  const logo = (
    <image
      href="/Instawork.svg"
      style={setup.mono ? { filter: "brightness(0)" } : undefined}
      width={170}
      height={27}
      x={tall ? 25 : 2}
      y={tall ? 6 : 21}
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
          viewBox={tall ? "0 0 220 470" : "0 0 470 220"}
          preserveAspectRatio="xMidYMid meet"
        >
          {logo}
          <Line
            text={ic}
            x={tall ? 110 : 468}
            y={tall ? 108 : 56}
            anchor={tall ? "middle" : "end"}
            size={54 * k}
            width={tall ? 216 : 278}
          />
          <path
            d={tall ? "M1 137H219" : "M1 73H469"}
            stroke="black"
            strokeWidth={3}
          />
          <Line
            text={sender}
            x={tall ? 110 : 2}
            y={baseline}
            anchor={tall ? "middle" : "start"}
            size={30 * k}
            width={tall ? 215 : 252}
            shorten
          />
          <Line
            text={city}
            x={tall ? 110 : 2}
            y={baseline + 31}
            anchor={tall ? "middle" : "start"}
            size={23 * k}
            width={tall ? 215 : 252}
            shorten
          />
          {!!reason && (
            <Line
              text={reason}
              x={tall ? 110 : 2}
              y={baseline + 58}
              anchor={tall ? "middle" : "start"}
              size={20 * k}
              width={tall ? 215 : 252}
              shorten
            />
          )}
          <rect
            x={mid - 101}
            y={tall ? 291 : 98}
            rx={6}
            width={202}
            height={56}
            fill={badgeFill}
          />
          <Line
            text={badge}
            x={mid}
            y={tall ? 327 : 134}
            size={23 * k}
            width={185}
            fill={ink}
            anchor="middle"
          />
          <path
            d={tall ? "M1 368H219" : "M1 180H469"}
            stroke="black"
            strokeWidth={2}
            strokeDasharray="6 4"
          />
          <Line
            text="PRINTED ON"
            x={tall ? 110 : 2}
            y={tall ? 395 : 209}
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
              x={468}
              y={209}
              size={21}
              width={345}
              anchor="end"
            />
          )}
        </svg>
      </g>
    </svg>
  );
}

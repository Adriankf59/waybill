"use client";
// Parts of the landing page that draw themselves: rolling nav labels,
// odometer numbers, dot icons, the address diagram, the FAQ and the footer
// wordmark.
import { useEffect, useRef, useState, type CSSProperties, type PointerEvent } from "react";

import { decodeContract, encodeMuxedContract } from "../../lib/strkey.ts";

/** A CSS custom property in a style object. */
export const vars = (values: Record<string, string | number>) => values as CSSProperties;
export const clamp = (value: number, min = 0, max = 1) => Math.min(max, Math.max(min, value));

/* ------------------------------------------------------- example contract */

// A made-up contract ID with a valid checksum: the addresses below are real,
// well-formed W addresses that belong to nobody.
export const EXAMPLE_CONTRACT = "CCAT62BEIRIVMCPVL6LYRJNBXHAMD2A37VO7PZ2DKLEEP7LSCW33CVV4";
const CONTRACT_ID = decodeContract(EXAMPLE_CONTRACT);
export const addressOf = (id: number) => encodeMuxedContract(CONTRACT_ID, id);
export const shortAddress = (address: string) => `${address.slice(0, 4)}…${address.slice(-6)}`;
export const invoiceLabel = (id: number) => `#${String(id).padStart(4, "0")}`;

/* ------------------------------------------------------------- nav labels */

/** Every letter is a two-row column that slides up on hover. Label the parent with the text. */
export function RollLetters({ text }: { text: string }) {
  return (
    <>
      {[...text].map((char, index) => (
        <span key={index} className="l" aria-hidden="true" style={vars({ "--n": index })}>
          <span>{char}</span>
          <span>{char}</span>
        </span>
      ))}
    </>
  );
}

/* --------------------------------------------------- numbers as odometers */

function runOfDigits(seed: number, length: number, last: number): number[] {
  const run: number[] = [];
  let value = seed * 7 + 3;
  for (let i = 0; i < length - 1; i++) {
    value = (value * 13 + 7) % 10;
    run.push(value);
  }
  run.push(last);
  return run;
}

/**
 * Each digit is a reel: a column of digits that rolls up to its value when
 * the figure scrolls into view. Later reels roll through more digits, so the
 * number settles from left to right.
 */
export function Reel({ text }: { text: string }) {
  const long = text.length > 4;
  return (
    <>
      {[...text].map((char, index) => {
        if (!/\d/.test(char)) return <span key={index}>{char}</span>;
        const sequence = runOfDigits(index + text.length, long ? 12 : 9 + index * 5, Number(char));
        return (
          <span key={index} className="reel" aria-hidden="true">
            <span className="reel__col" style={vars({ "--to": sequence.length - 1, "--n": index })}>
              {sequence.map((value, row) => (
                <span key={row}>{value}</span>
              ))}
            </span>
          </span>
        );
      })}
    </>
  );
}

/* ------------------------------------------------- dot icons with a lens */

const ICONS: Record<string, string[]> = {
  doc: [
    "...#######...", "...#.....#...", "...#.###.#...", "...#.....#...", "...#.###.#...",
    "...#.....#...", "...#.#...#...", "...#.....#...", "...#######...",
  ],
  shop: [
    ".###########.", ".#.#.#.#.#.#.", ".###########.", "..#.......#..", "..#.###...#..",
    "..#.#.#...#..", "..#.#.#...#..", "..#.#.#...#..", "..#########..",
  ],
  dev: [
    ".............", "...#.....#...", "..#....#..#..", ".#.....#...#.", "#.....#.....#",
    ".#....#....#.", "..#..#....#..", "...#.....#...", ".............",
  ],
};
const LENS_RADIUS = 54;

/** Dots swell and brighten under the cursor, like a lens passing over them. */
export function Matrix({ icon, reduceMotion }: { icon: keyof typeof ICONS; reduceMotion: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const dots = (ICONS[icon] ?? []).flatMap((line) => [...line].map((char, column) => ({ on: char === "#", column })));

  const move = (event: PointerEvent<HTMLDivElement>) => {
    const matrix = ref.current;
    if (matrix === null || event.pointerType !== "mouse" || reduceMotion) return;
    matrix.classList.add("is-lens");
    const rect = matrix.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    for (const dot of matrix.children as HTMLCollectionOf<HTMLElement>) {
      const distance = Math.hypot(dot.offsetLeft + 3 - x, dot.offsetTop + 3 - y);
      dot.style.setProperty("--f", clamp(1 - distance / LENS_RADIUS).toFixed(3));
    }
  };
  const leave = () => {
    const matrix = ref.current;
    if (matrix === null) return;
    matrix.classList.remove("is-lens");
    for (const dot of matrix.children as HTMLCollectionOf<HTMLElement>) dot.style.setProperty("--f", "0");
  };

  return (
    <div ref={ref} className="matrix" data-icon={icon} aria-hidden="true" onPointerMove={move} onPointerLeave={leave}>
      {dots.map((dot, index) => (
        <i key={index} className={dot.on ? "on" : ""} style={vars({ "--c": dot.column })} />
      ))}
    </div>
  );
}

/* ------------------------------------------------------- scroll reveals */

/** True once `ref` has been at least `threshold` in view; stays true. */
export function useSeen<T extends Element>(threshold: number) {
  const ref = useRef<T>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (node === null || seen) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        setSeen(true);
        observer.disconnect();
      },
      { threshold },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [threshold, seen]);
  return [ref, seen] as const;
}

/* ------------------------------------------------------------- diagram */

export type Row = { id: number; amount: string; status: "paid" | "awaiting" | "partial" };
export const MAX_ROWS = 8;
const NEW_AMOUNTS = ["64.00", "250.00", "18.90", "1,200.00"];
export const FIRST_ROWS: Row[] = [
  { id: 41, amount: "120.00", status: "paid" },
  { id: 42, amount: "75.50", status: "awaiting" },
  { id: 43, amount: "310.00", status: "partial" },
  { id: 44, amount: "48.00", status: "paid" },
  { id: 45, amount: "900.00", status: "awaiting" },
];
export function nextRow(rows: Row[]): Row {
  const id = (rows.at(-1)?.id ?? 40) + 1;
  return { id, amount: NEW_AMOUNTS[id % NEW_AMOUNTS.length] ?? "64.00", status: "awaiting" };
}

/* ------------------------------------------------------ hero and sheet art */

/** Dim blue blocks of light: each column holds one or two soft rectangles on their own slow clock. */
export const HERO_LIGHTS = (() => {
  let seed = 11;
  const random = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  const lights: Record<string, string>[] = [];
  for (let column = 0; column < 17; column++) {
    for (let block = 0; block < (random() > 0.55 ? 2 : 1); block++) {
      lights.push({
        "--x": `${(column * 6 + random() * 3).toFixed(1)}%`,
        "--w": `${(1.6 + random() * 4.4).toFixed(1)}%`,
        "--top": `${(random() * 62 - 6).toFixed(1)}%`,
        "--h": `${(16 + random() * 34).toFixed(1)}%`,
        "--a": (0.12 + random() * 0.24).toFixed(2),
        "--t": `${(3 + random() * 4).toFixed(1)}s`,
        "--d": `${(-random() * 9).toFixed(1)}s`,
      });
    }
  }
  return lights;
})();

export const HERO_TAGS: [number, string, string][] = [
  [41, "45.6%", "26%"],
  [42, "66.8%", "19%"],
  [43, "78.9%", "35%"],
  [44, "92.6%", "24%"],
];

/** The sheet's edges: horizontal lines that thicken into solid white. */
const EDGE_LINES = 24;
export const EDGE_TOP = Array.from({ length: EDGE_LINES }, (_, line) => `${(Math.pow((line + 1) / EDGE_LINES, 1.5) * 100).toFixed(1)}%`);
export const EDGE_END = Array.from({ length: EDGE_LINES }, (_, line) => `${(Math.pow(1 - line / EDGE_LINES, 1.5) * 100).toFixed(1)}%`);

/* --------------------------------------------------------- footer mark */

const MARK_HEIGHT = 330;
const MARK_SOLID = 190; // letters stay whole above this line
const MARK_PITCH = 7;

/**
 * Footer wordmark: solid letters whose lower part dissolves into horizontal
 * lines. The mask is one block on top, then lines that thin out downward.
 */
export function FooterMark({ onSeen }: { onSeen: () => void }) {
  const ref = useRef<SVGSVGElement>(null);
  const measure = useRef<SVGTextElement>(null);
  const [width, setWidth] = useState(1400);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let live = true;
    void document.fonts.ready.then(() => {
      if (!live || measure.current === null) return;
      setWidth(Math.ceil(measure.current.getComputedTextLength()) + 12);
      setReady(true);
    });
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    const node = ref.current;
    if (node === null) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        onSeen();
        observer.disconnect();
      },
      { threshold: 0.3 },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [onSeen]);

  const count = Math.floor((MARK_HEIGHT - MARK_SOLID) / MARK_PITCH);
  const lines = Array.from({ length: count }, (_, line) => ({
    y: MARK_SOLID + line * MARK_PITCH,
    height: MARK_PITCH * (1 - (line + 1) / (count + 1)) * 0.92,
  }));

  return (
    <svg ref={ref} className="footer__mark" viewBox={`0 0 ${width} ${MARK_HEIGHT}`} preserveAspectRatio="xMinYMin meet" aria-hidden="true">
      <defs>
        <mask id="mark-mask" maskUnits="userSpaceOnUse" x="0" y="0" width="1600" height="330">
          {ready ? (
            <>
              <rect x="0" y="0" width={width} height={MARK_SOLID} fill="#fff" />
              {lines.map((line) => (
                <rect key={line.y} x="0" y={line.y} width={width} height={line.height.toFixed(2)} fill="#fff" />
              ))}
            </>
          ) : null}
        </mask>
      </defs>
      <text ref={measure} className="measure" x="0" y="362">
        Waybill
      </text>
      <text className="word" x="0" y="362" mask="url(#mark-mask)">
        Waybill
      </text>
    </svg>
  );
}

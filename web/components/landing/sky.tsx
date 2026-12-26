"use client";
// The first screen's background: light that runs up and down in still columns.
// A drawing, and hidden from a reader of the text.
import { useRef, type CSSProperties } from "react";

import { useLight, useLive } from "./motion.ts";

/** Each light's column, where it hangs, how many seconds one way takes it, and how far into its way it starts. */
const BEAMS: [column: number, top: number, seconds: number, into: number][] = [
  [0, 4, 13, 5],
  [1, -22, 9, 7],
  [3, -8, 11, 2],
  [4, 14, 14, 9],
  [5, -26, 10, 4],
  [6, 2, 12, 11],
  [8, -14, 9, 1],
  [9, 8, 13, 8],
  [10, -28, 11, 6],
  [11, -4, 15, 3],
  [13, -18, 10, 9],
  [14, 6, 12, 2],
  [15, -12, 14, 12],
];

export function Sky() {
  const sky = useRef<HTMLDivElement>(null);
  const live = useLive(sky);
  useLight(sky, live);
  return (
    <div className="sky" ref={sky} data-live={live || undefined} aria-hidden="true">
      <i className="sky__light" data-depth="1" />
      {BEAMS.map(([column, top, seconds, into]) => (
        <i key={column} className="sky__beam" style={{ "--c": column, "--y": `${top}%`, "--t": `${seconds}s`, "--d": `${-into}s` } as CSSProperties} />
      ))}
      <i className="sky__columns" />
    </div>
  );
}

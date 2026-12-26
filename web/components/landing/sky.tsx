"use client";
// The first screen's background: ledgers that close one after another, on
// their way past the strip. A drawing, and hidden from a reader of the text.
import { useRef } from "react";

import { useLight, useLive } from "./motion.ts";

export function Sky() {
  const sky = useRef<HTMLDivElement>(null);
  const live = useLive(sky);
  useLight(sky, live);
  return (
    <div className="sky" ref={sky} data-live={live || undefined} aria-hidden="true">
      <i className="sky__light" data-depth="1" />
      <i className="sky__pillars" data-depth="-0.012" />
      <i className="sky__rail" data-depth="-0.02" />
    </div>
  );
}

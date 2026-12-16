"use client";
import { useEffect, useRef } from "react";

/**
 * Runs `tick` now and then every `ms` while the page is visible. The latest
 * `tick` is always the one called, so it may close over fresh state.
 */
export function usePoll(tick: () => void | Promise<void>, ms: number, enabled = true) {
  const latest = useRef(tick);
  latest.current = tick;

  useEffect(() => {
    if (!enabled) return;
    void latest.current();
    const timer = setInterval(() => {
      if (!document.hidden) void latest.current();
    }, ms);
    return () => clearInterval(timer);
  }, [ms, enabled]);
}

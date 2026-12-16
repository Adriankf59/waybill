"use client";
// The landing page's motion: eased wheel scrolling, the pinned flow section,
// the dot cursor and the magnetic buttons. Each hook listens on the window
// while the page is mounted and writes styles straight to the elements it
// moves, so a frame never waits for React.
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

import { clamp } from "./pieces.tsx";

/** Follows the system setting, and marks <html> with `rm` so CSS can stand still too. */
export function useReducedMotion() {
  const [reduce, setReduce] = useState(false);
  const ref = useRef(reduce);
  useEffect(() => {
    const query = matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => {
      ref.current = query.matches;
      setReduce(query.matches);
      document.documentElement.classList.toggle("rm", query.matches);
    };
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);
  return [reduce, ref] as const;
}

/* ---------------------------------------------------------- smooth scroll */

const SCROLL_EASE = 0.1;

/**
 * Wheel input eases toward its target instead of jumping. Touch, keyboard
 * and scrollbar dragging stay native and simply resync the target. In-page
 * links glide with the same easing. Returns `glideTo(top)`.
 */
export function useSmoothScroll(reduce: RefObject<boolean>) {
  const state = useRef({ target: 0, current: 0, gliding: false });

  const glideTo = useCallback((top: number) => {
    const scroll = state.current;
    const max = document.documentElement.scrollHeight - innerHeight;
    scroll.target = clamp(top, 0, max);
    if (scroll.gliding) return;
    scroll.gliding = true;
    scroll.current = scrollY;
    const glide = () => {
      scroll.current += (scroll.target - scroll.current) * SCROLL_EASE;
      if (Math.abs(scroll.target - scroll.current) < 0.5) scroll.current = scroll.target;
      scrollTo({ top: scroll.current, behavior: "instant" });
      if (scroll.current === scroll.target) scroll.gliding = false;
      else requestAnimationFrame(glide);
    };
    requestAnimationFrame(glide);
  }, []);

  useEffect(() => {
    const scroll = state.current;
    scroll.target = scroll.current = scrollY;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || reduce.current) return;
      event.preventDefault();
      const delta = event.deltaMode === 1 ? event.deltaY * 32 : event.deltaY;
      glideTo((scroll.gliding ? scroll.target : scrollY) + delta);
    };
    const onScroll = () => {
      if (!scroll.gliding) scroll.target = scroll.current = scrollY;
    };
    const onClick = (event: MouseEvent) => {
      const link = (event.target as Element | null)?.closest?.<HTMLAnchorElement>('a[href^="#"]');
      const hash = link?.getAttribute("href") ?? "";
      const target = hash.length > 1 ? document.querySelector(hash) : null;
      if (target === null || reduce.current) return;
      event.preventDefault();
      glideTo(target.getBoundingClientRect().top + scrollY);
      history.replaceState(null, "", hash);
    };
    addEventListener("wheel", onWheel, { passive: false });
    addEventListener("scroll", onScroll, { passive: true });
    document.addEventListener("click", onClick);
    return () => {
      removeEventListener("wheel", onWheel);
      removeEventListener("scroll", onScroll);
      document.removeEventListener("click", onClick);
    };
  }, [glideTo, reduce]);

  return glideTo;
}

/* -------------------------------------------------------- scroll timeline */

const PANEL_OFFSET = 14; // how far each landed panel sits from the one beneath it
const PANEL_GAP = 16;

/**
 * What the page does as it scrolls: the nav's states, the hero leaving once
 * covered, and the flow section, where vertical scroll slides each panel in
 * from the right until it lands on the stack.
 */
export function useScrollScene(parts: {
  nav: RefObject<HTMLElement | null>;
  hero: RefObject<HTMLElement | null>;
  main: RefObject<HTMLElement | null>;
  flow: RefObject<HTMLElement | null>;
  reduce: RefObject<boolean>;
  onStep: (step: number) => void;
  onLeave: () => void;
}) {
  const latest = useRef(parts);
  latest.current = parts;

  useEffect(() => {
    const wide = matchMedia("(min-width: 981px)");
    let ticking = false;

    const update = () => {
      ticking = false;
      const { nav, hero, main, flow, reduce, onStep, onLeave } = latest.current;
      if (nav.current === null || hero.current === null || main.current === null || flow.current === null) return;
      // The ledger readout in the nav belongs to the hero only.
      nav.current.classList.toggle("is-top", scrollY < innerHeight * 0.5);
      // Once the sheet has covered the hero, take it away so the sheet's closing
      // lines uncover the footer rather than the hero still pinned behind it.
      hero.current.classList.toggle("is-gone", scrollY > innerHeight * 1.5);
      // As the footer comes into view the nav slides up and out of the way.
      const leaving = main.current.getBoundingClientRect().bottom < innerHeight * 0.82;
      if (leaving && !nav.current.classList.contains("is-away")) onLeave();
      nav.current.classList.toggle("is-away", leaving);

      const panels = [...flow.current.querySelectorAll<HTMLElement>(".panel")];
      const first = panels[0];
      if (first === undefined) return;
      const pinned = wide.matches && !reduce.current;
      const rect = flow.current.getBoundingClientRect();
      const travel = Math.max(1, rect.height - innerHeight);
      const q = clamp(-rect.top / travel) * (panels.length - 1);
      const width = first.offsetWidth + PANEL_GAP;
      panels.forEach((panel, index) => {
        if (!pinned) {
          panel.style.transform = "";
          panel.classList.add("is-in");
          return;
        }
        const x = index * PANEL_OFFSET + Math.max(0, index - q) * width;
        panel.style.transform = `translate3d(${x.toFixed(1)}px, 0, 0)`;
        if (q > index - 0.45 && rect.top < innerHeight * 0.6) panel.classList.add("is-in");
      });
      onStep(Math.round(q));
    };
    const request = () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(update);
    };
    update();
    addEventListener("scroll", request, { passive: true });
    addEventListener("resize", request);
    wide.addEventListener("change", request);
    return () => {
      removeEventListener("scroll", request);
      removeEventListener("resize", request);
      wide.removeEventListener("change", request);
    };
  }, []);
}

/* ---------------------------------------------------------------- cursor */

/**
 * A dot follows the pointer. It becomes a ring over links and buttons, and a
 * small label where the section asks for one (`data-cursor` names the text).
 * The hero's x/y readout and the magnetic buttons follow the same pointer.
 */
export function usePointer(parts: {
  cursor: RefObject<HTMLElement | null>;
  label: RefObject<HTMLElement | null>;
  x: RefObject<HTMLElement | null>;
  y: RefObject<HTMLElement | null>;
  reduce: RefObject<boolean>;
  text: (key: string) => string;
}) {
  const latest = useRef(parts);
  latest.current = parts;

  useEffect(() => {
    const root = document.documentElement;
    const at = { x: -40, y: -40 };
    let goal: { x: number; y: number } | null = null;
    let cursorFrame = 0;
    let pointerFrame = 0;

    const follow = () => {
      const cursor = latest.current.cursor.current;
      if (goal === null || cursor === null) return;
      at.x += (goal.x - at.x) * 0.3;
      at.y += (goal.y - at.y) * 0.3;
      cursor.style.setProperty("--x", `${at.x.toFixed(1)}px`);
      cursor.style.setProperty("--y", `${at.y.toFixed(1)}px`);
      const settled = Math.abs(goal.x - at.x) + Math.abs(goal.y - at.y) < 0.3;
      cursorFrame = settled ? 0 : requestAnimationFrame(follow);
    };

    const MAGNET_RADIUS = 80;
    const MAGNET_PULL = 8;
    const onPointerFrame = () => {
      pointerFrame = 0;
      const { x, y } = latest.current;
      if (goal === null) return;
      if (x.current) x.current.textContent = String(Math.round(goal.x));
      if (y.current) y.current.textContent = String(Math.round(goal.y));
      for (const node of document.querySelectorAll<HTMLElement>(".magnetic")) {
        const rect = node.getBoundingClientRect();
        const dx = Math.max(rect.left - goal.x, 0, goal.x - rect.right);
        const dy = Math.max(rect.top - goal.y, 0, goal.y - rect.bottom);
        const strength = clamp(1 - Math.hypot(dx, dy) / MAGNET_RADIUS);
        const cx = goal.x - (rect.left + rect.width / 2);
        const cy = goal.y - (rect.top + rect.height / 2);
        const length = Math.hypot(cx, cy) || 1;
        const reach = Math.min(MAGNET_PULL, length) * strength;
        node.style.setProperty("--mx", `${((cx / length) * reach).toFixed(2)}px`);
        node.style.setProperty("--my", `${((cy / length) * reach).toFixed(2)}px`);
      }
    };

    const onMove = (event: PointerEvent) => {
      const { cursor, label, reduce, text } = latest.current;
      if (event.pointerType !== "mouse" || reduce.current || cursor.current === null) return;
      if (goal === null) {
        at.x = event.clientX;
        at.y = event.clientY;
        root.classList.add("has-cursor");
      }
      goal = { x: event.clientX, y: event.clientY };
      if (!cursorFrame) cursorFrame = requestAnimationFrame(follow);
      if (!pointerFrame) pointerFrame = requestAnimationFrame(onPointerFrame);

      const target = event.target as Element | null;
      const link = target?.closest?.("a, button, .row");
      const labelled = link ? null : target?.closest?.<HTMLElement>("[data-cursor]");
      cursor.current.classList.toggle("is-link", Boolean(link));
      cursor.current.classList.toggle("is-label", Boolean(labelled));
      if (labelled && label.current) label.current.textContent = text(labelled.dataset.cursor ?? "");
    };
    const onLeave = () => root.classList.remove("has-cursor");
    const onEnter = () => {
      if (goal !== null) root.classList.add("has-cursor");
    };

    addEventListener("pointermove", onMove);
    document.addEventListener("pointerleave", onLeave);
    document.addEventListener("pointerenter", onEnter);
    return () => {
      removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerleave", onLeave);
      document.removeEventListener("pointerenter", onEnter);
      cancelAnimationFrame(cursorFrame);
      cancelAnimationFrame(pointerFrame);
      root.classList.remove("has-cursor");
    };
  }, []);
}

/* ------------------------------------------------------------ live ledger */

/** The latest testnet ledger, read every few seconds while the page is visible. Null until known. */
export function useLatestLedger(ms = 6000) {
  const [ledger, setLedger] = useState<number | null>(null);
  useEffect(() => {
    const poll = async () => {
      if (document.hidden) return;
      try {
        const response = await fetch("https://soroban-testnet.stellar.org", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLatestLedger" }),
        });
        const sequence = ((await response.json()) as { result?: { sequence?: unknown } })?.result?.sequence;
        if (typeof sequence === "number" && Number.isInteger(sequence)) setLedger(sequence);
      } catch {
        /* offline or blocked: keep the last known value */
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), ms);
    document.addEventListener("visibilitychange", poll);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [ms]);
  return ledger;
}

"use client";
// When the landing page may move. Nothing moves that is off screen, in a tab
// nobody looks at, or for a reader whose system asks for less motion: every
// piece asks `useLive` first. How a piece moves is in `site.css`, and each
// movement ends on the page as the server sent it. Scrolling is the reader's:
// it is listened to here and never steered.
import { useEffect, useState, type RefObject } from "react";

/** False on the server, and for a reader who asked for less motion. */
export function useMotion(): boolean {
  const [welcome, setWelcome] = useState(false);
  useEffect(() => {
    const less = matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setWelcome(!less.matches);
    sync();
    less.addEventListener("change", sync);
    return () => less.removeEventListener("change", sync);
  }, []);
  return welcome;
}

/**
 * Whether `part` may move now: it is on screen, the tab is looked at, and
 * motion is welcome. With a `share`, that much of it has to have come into
 * view first; from then on it counts until it has left.
 */
export function useLive(part: RefObject<Element | null>, share = 0): boolean {
  const welcome = useMotion();
  const [live, setLive] = useState(false);
  useEffect(() => {
    const element = part.current;
    if (element === null || !welcome) return;
    let shown = false;
    const sync = () => setLive(shown && document.visibilityState === "visible");
    const watch = new IntersectionObserver(
      (entries) => {
        const now = entries.at(-1);
        shown = now !== undefined && now.isIntersecting && (shown || now.intersectionRatio >= share);
        sync();
      },
      { threshold: [0, share] },
    );
    watch.observe(element);
    document.addEventListener("visibilitychange", sync);
    return () => {
      watch.disconnect();
      document.removeEventListener("visibilitychange", sync);
      setLive(false);
    };
  }, [part, share, welcome]);
  return live;
}

/** How long a page has to be still to be at rest, in milliseconds. */
const STILL = 500;

/**
 * What has `data-rise` rises into its place when the reader first gets to it.
 * It waits out of sight only while the page is on the move. At rest every part
 * of the page can be seen, reached or not: by whoever prints it, searches it,
 * or takes a picture of the whole of it. What was on screen before it could
 * wait is "seen": it stays where it is, and only what is drawn in it plays.
 */
export function useArrivals(page: RefObject<HTMLElement | null>) {
  const welcome = useMotion();
  useEffect(() => {
    if (!welcome || page.current === null) return;
    // What was not reached yet, in the order of the page.
    let ahead = [...page.current.querySelectorAll<HTMLElement>("[data-rise]")];
    let still = 0;
    let moving = false;
    const mark = (part: HTMLElement, state: "" | "wait" | "in" | "seen") => {
      if (part.dataset.rise !== state) part.dataset.rise = state;
    };
    const watch = new IntersectionObserver(
      (entries) => {
        const reached = new Set(entries.filter((entry) => entry.isIntersecting).map((entry) => entry.target));
        // Whoever jumps has passed what lies between.
        const passed = Math.max(0, ...ahead.map((part, index) => (reached.has(part) ? index + 1 : 0)));
        for (const part of ahead.splice(0, passed)) {
          mark(part, !reached.has(part) ? "" : part.dataset.rise === "wait" ? "in" : "seen");
          watch.unobserve(part);
        }
      },
      { rootMargin: "0px 0px -8% 0px" },
    );
    const rest = () => {
      moving = false;
      for (const part of ahead) mark(part, part.getBoundingClientRect().top < innerHeight && part.dataset.rise === "wait" ? "in" : "");
    };
    const move = () => {
      clearTimeout(still);
      still = window.setTimeout(rest, STILL);
      if (moving) return;
      moving = true;
      // What is on screen already stays as it is.
      const below = ahead.map((part) => part.getBoundingClientRect().top >= innerHeight);
      ahead.forEach((part, index) => below[index] && mark(part, "wait"));
    };
    for (const part of ahead) watch.observe(part);
    addEventListener("scroll", move, { passive: true });
    return () => {
      removeEventListener("scroll", move);
      clearTimeout(still);
      watch.disconnect();
      for (const part of ahead) mark(part, "");
      ahead = [];
    };
  }, [page, welcome]);
}

/** How long, in milliseconds, the light needs for about two thirds of the way to the pointer. */
const LIGHT_LAG = 130;

/**
 * Lets the layers of `sky` follow the pointer over the section around it, each
 * by its own `data-depth`: 1 goes where the pointer is, a small number shifts a
 * little. Frames are asked for only while there is a way left to go.
 */
export function useLight(sky: RefObject<HTMLElement | null>, live: boolean) {
  useEffect(() => {
    const section = sky.current?.parentElement;
    if (!live || !section || !matchMedia("(hover: hover)").matches) return;
    const layers = [...(sky.current as HTMLElement).querySelectorAll<HTMLElement>("[data-depth]")];
    const light = layers[0] as HTMLElement;
    const now = { x: 0, y: 0 };
    let goal = { x: 0, y: 0 };
    let frame = 0;
    let last = 0;
    const step = (time: number) => {
      const part = 1 - Math.exp(-(time - last) / LIGHT_LAG);
      last = time;
      now.x += (goal.x - now.x) * part;
      now.y += (goal.y - now.y) * part;
      for (const layer of layers) {
        const depth = Number(layer.dataset.depth);
        layer.style.translate = `${(now.x * depth).toFixed(1)}px ${(now.y * depth).toFixed(1)}px`;
      }
      frame = Math.hypot(goal.x - now.x, goal.y - now.y) > 0.5 ? requestAnimationFrame(step) : 0;
    };
    const go = (x: number, y: number) => {
      goal = { x, y };
      if (frame !== 0) return;
      last = performance.now();
      frame = requestAnimationFrame(step);
    };
    const follow = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const box = section.getBoundingClientRect();
      // From where the light rests, which is where the stylesheet puts it.
      go(event.clientX - box.left - light.offsetLeft - light.offsetWidth / 2, event.clientY - box.top - light.offsetTop - light.offsetHeight / 2);
    };
    const home = () => go(0, 0);
    section.addEventListener("pointermove", follow, { passive: true });
    section.addEventListener("pointerleave", home);
    return () => {
      section.removeEventListener("pointermove", follow);
      section.removeEventListener("pointerleave", home);
      cancelAnimationFrame(frame);
    };
  }, [sky, live]);
}

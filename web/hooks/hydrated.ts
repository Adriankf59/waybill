"use client";
import { useSyncExternalStore } from "react";

const subscribe = () => () => {};

/**
 * False on the server and while React hydrates the page, true after. Pages
 * whose content depends on the query string or `localStorage` render a shell
 * until then, so the HTML from the server and the first render in the
 * browser always agree.
 */
export const useHydrated = () =>
  useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );

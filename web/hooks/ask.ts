"use client";
// A dialog that can be awaited: `ask(props)` opens it and resolves with the
// value it was closed with ("" when dismissed).
import { useCallback, useRef, useState } from "react";

export interface Asking<P> {
  /** Props of the open dialog, or null when it is closed. */
  open: P | null;
  ask: (props: P) => Promise<string>;
  answer: (value: string) => void;
}

export function useAsk<P>(): Asking<P> {
  const [open, setOpen] = useState<P | null>(null);
  const resolver = useRef<((value: string) => void) | null>(null);

  const ask = useCallback((props: P) => {
    resolver.current?.(""); // a dialog left open counts as dismissed
    setOpen(props);
    return new Promise<string>((resolve) => {
      resolver.current = resolve;
    });
  }, []);

  const answer = useCallback((value: string) => {
    setOpen(null);
    const resolve = resolver.current;
    resolver.current = null;
    resolve?.(value);
  }, []);

  return { open, ask, answer };
}

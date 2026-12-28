import { useEffect, useReducer, useRef } from "react";
import { nextShown } from "./chat-utils";

const reducedMotion = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/** Reveals `text` progressively when `animate` is set, otherwise returns it whole. */
export function useTypewriter(text: string, animate: boolean): string {
  const shown = useRef(animate ? 0 : text.length);
  const [, rerender] = useReducer((n: number) => n + 1, 0);

  useEffect(() => {
    if (!animate || reducedMotion()) {
      shown.current = text.length;
      rerender();
      return;
    }
    let id = 0;
    const step = () => {
      shown.current = nextShown(shown.current, text.length);
      rerender();
      if (shown.current < text.length) id = requestAnimationFrame(step);
    };
    id = requestAnimationFrame(step);
    return () => cancelAnimationFrame(id);
  }, [text, animate]);

  return text.slice(0, Math.min(shown.current, text.length));
}

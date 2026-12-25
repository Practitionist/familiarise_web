import { useEffect, useRef, type MutableRefObject } from "react";

/**
 * Reports the step nearest the middle of the screen as the page scrolls.
 * Steps that are not laid out are ignored, so nothing is reported while all are hidden.
 */
export function useNearestStep<T extends HTMLElement>(
  onNearest: (index: number) => void,
): MutableRefObject<(T | null)[]> {
  const steps = useRef<(T | null)[]>([]);

  useEffect(() => {
    let frame = 0;
    const pick = () => {
      frame = 0;
      const middle = window.innerHeight / 2;
      let best = -1;
      let distance = Infinity;
      steps.current.forEach((step, i) => {
        const box = step?.getBoundingClientRect();
        if (!box?.height) return;
        const away = Math.abs((box.top + box.bottom) / 2 - middle);
        if (away < distance) {
          distance = away;
          best = i;
        }
      });
      if (best >= 0) onNearest(best);
    };
    const onScroll = () => {
      frame ||= window.requestAnimationFrame(pick);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.cancelAnimationFrame(frame);
    };
  }, [onNearest]);

  return steps;
}

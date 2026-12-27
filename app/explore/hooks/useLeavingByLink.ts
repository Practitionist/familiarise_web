"use client";

import { useEffect, useRef, type RefObject } from "react";

/**
 * True from a click on a link until the visitor clicks elsewhere, types or goes Back.
 * Next.js drops a navigation that is still loading when the address is rewritten, so a
 * delayed address write must not run while this is true: the click would be lost.
 */
export function useLeavingByLink(): RefObject<boolean> {
  const leaving = useRef(false);

  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      const link =
        event.target instanceof Element ? event.target.closest("a") : null;
      const opensElsewhere =
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey ||
        (link?.target && link.target !== "_self") ||
        link?.hasAttribute("download");
      if (!link?.href || opensElsewhere) {
        leaving.current = false;
        return;
      }
      const to = new URL(link.href);
      const here = window.location;
      leaving.current =
        to.origin === here.origin &&
        to.pathname + to.search !== here.pathname + here.search;
    };
    const onStay = () => {
      leaving.current = false;
    };
    // Capture: a card may stop the event before it reaches the document.
    document.addEventListener("click", onClick, true);
    document.addEventListener("input", onStay, true);
    window.addEventListener("popstate", onStay);
    return () => {
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("input", onStay, true);
      window.removeEventListener("popstate", onStay);
    };
  }, []);

  return leaving;
}

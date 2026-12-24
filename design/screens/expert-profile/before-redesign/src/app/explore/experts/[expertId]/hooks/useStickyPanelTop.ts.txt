"use client";

import { useEffect, useState, type RefObject } from "react";
import { useMediaQuery } from "@/hooks/use-media-query";

/** The panel pins only where it has a column of its own. */
const XL_QUERY = "(min-width: 1280px)";
/** The least top offset, for a page without the in-page tabs. */
const MIN_TOP_PX = 96;
/** Space kept between the panel and the screen's edge. */
const GAP_PX = 16;
const ANCHOR_TABS_SELECTOR = 'nav[aria-label="Profile sections"]';

/**
 * Where a sticky panel pins: `topPx` when it fits under it, else with its
 * bottom on screen (a negative top), so its last button is always visible.
 */
export function stickyPanelTop(
  panelHeight: number,
  viewportHeight: number,
  topPx: number = MIN_TOP_PX,
): number {
  return panelHeight + topPx + GAP_PX <= viewportHeight
    ? topPx
    : viewportHeight - panelHeight - GAP_PX;
}

/** Just below the in-page tabs once they are stuck under the site header. */
function topClearOfTabs(): number {
  const tabs = document.querySelector<HTMLElement>(ANCHOR_TABS_SELECTOR);
  if (!tabs) return MIN_TOP_PX;
  const stuckAt = Number.parseFloat(getComputedStyle(tabs).top) || 0;
  return Math.max(MIN_TOP_PX, stuckAt + tabs.offsetHeight + GAP_PX);
}

/** The sticky `top` for the booking panel from `xl` up; undefined below it. */
export function useStickyPanelTop(
  panelRef: RefObject<HTMLElement | null>,
): number | undefined {
  const wide = useMediaQuery(XL_QUERY);
  const [top, setTop] = useState<number>();

  useEffect(() => {
    const panel = panelRef.current;
    if (!wide || !panel) {
      setTop(undefined);
      return;
    }
    const update = () =>
      setTop(
        stickyPanelTop(
          panel.offsetHeight,
          window.innerHeight,
          topClearOfTabs(),
        ),
      );
    update();
    const observer = new ResizeObserver(update);
    observer.observe(panel);
    window.addEventListener("resize", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [wide, panelRef]);

  return top;
}

"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

/** The in-app address a plain click on a link would open, or null when the click is not ours to hold. */
function inAppHref(event: MouseEvent): string | null {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return null;
  }
  const anchor =
    event.target instanceof Element ? event.target.closest("a[href]") : null;
  if (!(anchor instanceof HTMLAnchorElement)) return null;
  if (anchor.hasAttribute("download")) return null;
  if (anchor.target !== "" && anchor.target !== "_self") return null;
  const url = new URL(anchor.href, window.location.href);
  // Another site unloads the page, which the browser's own prompt covers.
  if (url.origin !== window.location.origin) return null;
  const here = window.location;
  if (url.pathname === here.pathname && url.search === here.search) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * Guards unsaved work while `active`: the browser asks before the tab is
 * closed or reloaded, and a plain click on an in-app link is held in
 * `pendingHref` until `leave` or `stay` answers it, or `active` ends. New tabs, downloads,
 * modified clicks and other sites are left alone. The App Router cannot hold
 * Back or Forward, so those are not prompted.
 */
export function useLeaveGuard(active: boolean): {
  pendingHref: string | null;
  leave: () => void;
  stay: () => void;
} {
  const router = useRouter();
  const [pendingHref, setPendingHref] = useState<string | null>(null);

  useEffect(() => {
    if (!active) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    // Capture, so the link's own handler sees the click already held.
    const onClick = (event: MouseEvent) => {
      const href = inAppHref(event);
      if (href === null) return;
      event.preventDefault();
      setPendingHref(href);
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    document.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, [active]);

  // The work was saved while a link was held, so the click goes through.
  useEffect(() => {
    if (active || pendingHref === null) return;
    setPendingHref(null);
    router.push(pendingHref);
  }, [active, pendingHref, router]);

  const leave = useCallback(() => {
    if (pendingHref === null) return;
    setPendingHref(null);
    router.push(pendingHref);
  }, [pendingHref, router]);
  const stay = useCallback(() => setPendingHref(null), []);

  return { pendingHref: active ? pendingHref : null, leave, stay };
}

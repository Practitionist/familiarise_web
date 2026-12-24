"use client";

import { useEffect, useState, type ReactNode } from "react";

import { PRIMARY } from "@/components/explore/details/styles";

/** How little of the panel may still show under the header before the bar takes over. */
const HEADER_PX = 80;

/**
 * The phone's price and action, shown once the registration panel has scrolled
 * away and hidden again when the footer it would cover comes into view.
 */
export function PlanPhoneBar({
  panelId,
  price,
  note,
  action,
  disabled = false,
}: Readonly<{
  panelId: string;
  price: ReactNode;
  note: string;
  action: string;
  disabled?: boolean;
}>) {
  const [shown, setShown] = useState(false);

  useEffect(() => {
    const update = () => {
      const panel = document.getElementById(panelId)?.getBoundingClientRect();
      const footer = document.querySelector("footer")?.getBoundingClientRect();
      setShown(
        !!panel &&
          panel.height > 0 &&
          panel.bottom < HEADER_PX &&
          (!footer || footer.top > window.innerHeight),
      );
    };
    update();
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [panelId]);

  if (!shown) return null;

  const goToPanel = () => {
    const panel = document.getElementById(panelId);
    panel?.scrollIntoView({ block: "start" });
    panel
      ?.querySelector<HTMLElement>("[data-panel-action]")
      ?.focus({ preventScroll: true });
  };

  return (
    <div
      role="region"
      aria-label="Price and main action"
      className="fixed inset-x-0 bottom-0 z-40 flex items-center justify-between gap-3 border-t border-page-line bg-white px-4 pb-[max(0.625rem,env(safe-area-inset-bottom))] pt-2.5 md:px-8 lg:hidden"
    >
      <p className="min-w-0">
        <b className="block whitespace-nowrap font-headline text-[1.75rem] font-extrabold leading-tight">
          {price}
        </b>
        <span className="block text-[0.8125rem] leading-snug">{note}</span>
      </p>
      <button
        type="button"
        onClick={goToPanel}
        disabled={disabled}
        className={`${PRIMARY} max-w-[56%] flex-none text-[0.9375rem]`}
      >
        {action}
      </button>
    </div>
  );
}

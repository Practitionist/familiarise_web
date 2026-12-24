"use client";

import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";

import { cn } from "@/utils/tailwind";

import { PRIMARY } from "./styles";

/**
 * The price and the one action at the foot of a phone or tablet, once the panel
 * has scrolled away. It stays out of the way of the panel and the footer.
 */
export function PhoneBar({
  panelId,
  price,
  note,
  label,
  href,
  onAction,
}: Readonly<{
  panelId: string;
  price: ReactNode;
  note?: string;
  label: string;
  /** Where the action goes, or what it does. With neither, it shows as unavailable. */
  href?: string;
  onAction?: () => void;
}>) {
  const [shown, setShown] = useState(false);

  useEffect(() => {
    const update = () => {
      const panel = document.getElementById(panelId);
      const footer = [...document.querySelectorAll("footer")].at(-1);
      setShown(
        Boolean(panel) &&
          panel!.getBoundingClientRect().bottom < 0 &&
          (!footer || footer.getBoundingClientRect().top > window.innerHeight),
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

  const action = cn(PRIMARY, "min-h-12 max-w-[56%] flex-none px-4");
  return (
    <div
      role="region"
      aria-label="Price and main action"
      className="fixed inset-x-0 bottom-0 z-30 flex items-center justify-between gap-3 border-t-[1.5px] border-page-line bg-white px-4 pb-[calc(0.625rem+env(safe-area-inset-bottom))] pt-2.5 shadow-[0_-8px_24px_#0000001f] md:px-8 lg:hidden"
    >
      <p className="min-w-0">
        <b className="block whitespace-nowrap font-headline text-2xl font-extrabold leading-tight">
          {price}
        </b>
        {note && <span className="block truncate text-sm">{note}</span>}
      </p>
      {href ? (
        <Link href={href} className={action}>
          {label}
        </Link>
      ) : (
        <button
          type="button"
          onClick={onAction}
          disabled={!onAction}
          className={action}
        >
          {label}
        </button>
      )}
    </div>
  );
}

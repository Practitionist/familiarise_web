"use client";

import { useEffect, useState } from "react";

import { cn } from "@/utils/tailwind";

import { CtaLink } from "./CtaLink";
import type { Cta } from "./types";

/** Phone-only button bar that appears once the hero has scrolled away. */
export function StickyCta({
  cta,
  className,
}: Readonly<{ cta: Cta; className?: string }>) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const onScroll = () => setVisible(window.scrollY > 600);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  return (
    <div
      className={cn(
        "fixed inset-x-0 bottom-0 z-40 border-t border-page-line bg-white p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] transition-[transform,visibility] duration-300 motion-reduce:transition-none md:hidden",
        visible ? "visible translate-y-0" : "invisible translate-y-full",
      )}
    >
      <CtaLink cta={cta} className={cn("w-full py-4", className)} />
    </div>
  );
}

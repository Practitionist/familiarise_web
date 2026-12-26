"use client";

/**
 * The white page onboarding and the gate share: the logo bar, then the content
 * edge to edge. `MotionConfig` is set once here, so no animated block inside can
 * forget reduced motion.
 */

import { MotionConfig } from "framer-motion";
import type { CSSProperties, ReactNode } from "react";
import { hanken } from "@/components/marketing/font";
import { cn } from "@/utils/tailwind";

/** Near black: buttons and focus rings on these pages carry no page colour. */
const PALETTE = {
  "--page-deep": "#09090b",
  "--page-soft": "#f4f4f5",
  "--page-line": "#e4e4e7",
} as CSSProperties;

export function OnboardingShell({
  actions,
  children,
}: Readonly<{
  /** The right end of the logo bar. */
  actions?: ReactNode;
  children: ReactNode;
}>) {
  return (
    <MotionConfig reducedMotion="user">
      <div
        style={PALETTE}
        className={cn(
          hanken.variable,
          "min-h-svh overflow-x-clip bg-white text-zinc-950",
        )}
      >
        <header className="sticky top-[calc(var(--maintenance-banner-height,0px)+var(--announcement-bar-height,0px))] z-40 border-b border-zinc-200 bg-white">
          <div className="flex min-h-16 items-center justify-between gap-4 px-4 md:px-8 lg:min-h-20 xl:px-12">
            <span className="text-xl font-bold tracking-[-0.03em] lg:text-[1.625rem]">
              Familiarise
            </span>
            <div className="flex min-w-0 items-center gap-5">{actions}</div>
          </div>
        </header>
        <main className="px-4 pb-10 pt-6 md:px-8 md:pt-10 xl:px-12">
          {children}
        </main>
      </div>
    </MotionConfig>
  );
}

"use client";

/** One message in its own box: what happened, then what to do. */

import { cn } from "@/utils/tailwind";
import type { ReactNode } from "react";

type Tone = "warning" | "info";

const TONE_CLASS: Record<Tone, string> = {
  warning: "border-amber-300 bg-amber-50 text-amber-950",
  info: "border-zinc-300 bg-zinc-50 text-zinc-950",
};

export function OnboardingNotice({
  tone = "warning",
  title,
  actions,
  children,
  className,
  compact = false,
}: Readonly<{
  tone?: Tone;
  title?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
  /** One row, with the actions beside the words where they fit. */
  compact?: boolean;
}>) {
  return (
    <div
      // `status`, not `alert`: a saved-draft message can appear while the person
      // is typing, and must not talk over them.
      role="status"
      className={cn(
        "rounded-2xl border text-[0.9375rem] leading-relaxed",
        compact
          ? "flex flex-wrap items-center justify-between gap-x-4 px-3 text-sm md:px-4 md:text-[0.9375rem]"
          : "p-4",
        TONE_CLASS[tone],
        className,
      )}
    >
      {(title || children) && (
        <div className={cn(compact && "py-2")}>
          {title && <p className="font-bold">{title}</p>}
          {children && <div>{children}</div>}
        </div>
      )}
      {actions && (
        <div className={cn("flex flex-wrap gap-x-5", !compact && "mt-1")}>
          {actions}
        </div>
      )}
    </div>
  );
}

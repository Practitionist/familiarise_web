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
}: Readonly<{
  tone?: Tone;
  title?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
}>) {
  return (
    <div
      // `status`, not `alert`: a saved-draft message can appear while the person
      // is typing, and must not talk over them.
      role="status"
      className={cn(
        "rounded-2xl border p-4 text-[0.9375rem] leading-relaxed",
        TONE_CLASS[tone],
        className,
      )}
    >
      {title && <p className="font-bold">{title}</p>}
      {children && <div>{children}</div>}
      {actions && <div className="mt-1 flex flex-wrap gap-x-5">{actions}</div>}
    </div>
  );
}

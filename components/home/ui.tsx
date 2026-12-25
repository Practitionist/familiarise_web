import { ArrowUpRight } from "lucide-react";
import type { ReactNode } from "react";

import { WRAP } from "@/components/marketing/Section";
import { cn } from "@/utils/tailwind";

export const H2 =
  "text-balance font-headline text-[clamp(2.125rem,4.4vw,6rem)] font-extrabold leading-none tracking-[-0.045em]";
export const SILVER =
  "bg-[linear-gradient(100deg,#8e8e97,#fff_45%,#a3a3ad_75%,#e9e9ee)] bg-clip-text pb-[0.08em] text-transparent";
export const SILVER_DARK =
  "bg-[linear-gradient(100deg,#17131a,#8b8790_60%,#4c4750)] bg-clip-text pb-[0.08em] text-transparent";
export const PAD = "py-[clamp(3.75rem,7.5vw,7.25rem)]";
export const FOCUS =
  "focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-[3px] focus-visible:outline-page-deep";
export const FOCUS_LIGHT =
  "focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-[3px] focus-visible:outline-white";
export const BUTTON =
  "inline-flex min-h-[52px] items-center justify-center rounded-[14px] border-2 px-6 py-3 text-center font-bold transition-opacity hover:opacity-85";
export const TEXT_LINK =
  "inline-flex min-h-11 items-center gap-2 font-bold underline decoration-[1.5px] underline-offset-[5px] hover:opacity-75";

export function Arrow({ className }: Readonly<{ className?: string }>) {
  return (
    <ArrowUpRight
      aria-hidden="true"
      className={cn("h-5 w-5 flex-none", className)}
    />
  );
}

/** A section's title on the left and its one line, or actions, on the right. */
export function SectionHead({
  id,
  title,
  dark,
  children,
}: Readonly<{
  id: string;
  title: ReactNode;
  dark?: boolean;
  children?: ReactNode;
}>) {
  return (
    <div
      className={cn(
        WRAP,
        "mb-[clamp(1.75rem,4vw,3.5rem)] flex flex-wrap items-end justify-between gap-x-[60px] gap-y-5",
      )}
    >
      <h2 id={id} className={cn(H2, "max-w-[13em]")}>
        {title}
      </h2>
      {children && (
        <div
          className={cn(
            "max-w-[26em] md:text-[clamp(1rem,1.1vw,1.625rem)]",
            dark ? "text-zinc-400" : "text-zinc-600",
          )}
        >
          {children}
        </div>
      )}
    </div>
  );
}

/** Says that the drawing beside it is not a real booking or person. */
export function Illustration({ className }: Readonly<{ className?: string }>) {
  return (
    <p className={cn("mt-3 text-xs opacity-70", className)}>Illustration</p>
  );
}

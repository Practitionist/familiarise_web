import type { ReactNode } from "react";

import { cn } from "@/utils/tailwind";

const TONES = {
  plain: "bg-background text-foreground",
  lime: "bg-lime-300 text-zinc-950",
  ink: "bg-zinc-950 text-white",
} as const;

export function Section({
  title,
  intro,
  tone = "plain",
  split,
  children,
}: Readonly<{
  title: string;
  intro?: string;
  tone?: keyof typeof TONES;
  /** Keeps the heading in a side column while the content scrolls. */
  split?: boolean;
  children: ReactNode;
}>) {
  return (
    <section className={cn("py-16 md:py-24", TONES[tone])}>
      <div
        className={cn(
          "container mx-auto max-w-6xl px-4 md:px-6",
          split && "grid grid-cols-1 gap-10 lg:grid-cols-[2fr_3fr] lg:gap-16",
        )}
      >
        <div className={cn(split && "lg:sticky lg:top-28 lg:self-start")}>
          <h2 className="max-w-3xl text-fluid-3xl md:text-fluid-4xl font-extrabold tracking-tight">
            {title}
          </h2>
          {intro && (
            <p className="mt-4 max-w-xl text-fluid-lg leading-relaxed opacity-75">
              {intro}
            </p>
          )}
        </div>
        <div className={cn(!split && "mt-10 md:mt-12")}>{children}</div>
      </div>
    </section>
  );
}

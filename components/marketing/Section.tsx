import type { ReactNode } from "react";

import { cn } from "@/utils/tailwind";

const TONES = {
  plain: "bg-background",
  indigo: "bg-indigo-50 dark:bg-indigo-950/30",
  amber: "bg-amber-50 dark:bg-amber-950/20",
  lime: "bg-lime-50 dark:bg-lime-950/20",
} as const;

export function Section({
  title,
  intro,
  eyebrow,
  tone = "plain",
  children,
}: Readonly<{
  title: string;
  intro?: string;
  eyebrow?: string;
  tone?: keyof typeof TONES;
  children: ReactNode;
}>) {
  return (
    <section className={cn("py-16 md:py-28", TONES[tone])}>
      <div className="container mx-auto max-w-6xl px-4 md:px-6">
        {eyebrow && (
          <p className="mb-3 text-fluid-sm font-semibold uppercase tracking-widest text-indigo-600 dark:text-indigo-300">
            {eyebrow}
          </p>
        )}
        <h2 className="max-w-4xl text-fluid-3xl md:text-fluid-5xl font-extrabold tracking-tight text-foreground">
          {title}
        </h2>
        {intro && (
          <p className="mt-5 max-w-2xl text-fluid-lg leading-relaxed text-muted-foreground">
            {intro}
          </p>
        )}
        <div className="mt-10 md:mt-14">{children}</div>
      </div>
    </section>
  );
}

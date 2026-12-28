import Link from "next/link";

import { cn } from "@/utils/tailwind";

import type { Cta } from "./types";

export function CtaLink({
  cta,
  inverted,
  className,
}: Readonly<{ cta: Cta; inverted?: boolean; className?: string }>) {
  return (
    <Link
      href={cta.href}
      className={cn(
        "inline-flex items-center justify-center rounded-[14px] px-7 py-5 text-center font-bold transition-opacity hover:opacity-85 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-4 focus-visible:outline-current",
        inverted ? "bg-white text-page-deep" : "bg-page-deep text-white",
        className,
      )}
    >
      {cta.label}
    </Link>
  );
}

export function TextLink({
  cta,
  className,
}: Readonly<{ cta: Cta; className?: string }>) {
  return (
    <Link
      href={cta.href}
      className={cn(
        "font-bold underline underline-offset-[5px] hover:opacity-75",
        className,
      )}
    >
      {cta.label}
    </Link>
  );
}

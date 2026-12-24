import type { CSSProperties, ReactNode } from "react";

import { hanken } from "@/lib/fonts";
import { cn } from "@/utils/tailwind";

import { StickyCta } from "./StickyCta";
import type { Cta, Palette } from "./types";

/** Sets a page's colours and headline font for everything inside it. */
export function Shell({
  palette,
  cta,
  ctaClassName,
  children,
}: Readonly<{
  palette: Palette;
  cta: Cta;
  /** Recolours the phone's sticky button. */
  ctaClassName?: string;
  children: ReactNode;
}>) {
  const style = {
    "--page-deep": palette.deep,
    "--page-soft": palette.soft,
    "--page-line": palette.line,
  } as CSSProperties;
  return (
    <div
      style={style}
      className={cn(
        hanken.variable,
        "w-full overflow-x-clip bg-white pb-20 text-zinc-950 md:pb-0",
      )}
    >
      {children}
      <StickyCta cta={cta} className={ctaClassName} />
    </div>
  );
}

import type { CSSProperties, ReactNode } from "react";

import { cn } from "@/utils/tailwind";

import { hanken } from "./font";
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
  /** The phone's sticky button; a page with its own booking bar has none. */
  cta?: Cta;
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
    <main
      style={style}
      className={cn(
        hanken.variable,
        "w-full overflow-x-clip bg-white text-zinc-950 [@media(min-width:1700px)]:text-xl/normal",
      )}
    >
      {children}
      {cta && <StickyCta cta={cta} className={ctaClassName} />}
    </main>
  );
}

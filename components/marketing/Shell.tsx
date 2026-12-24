import type { CSSProperties, ReactNode } from "react";

import { hanken } from "@/lib/fonts";
import { cn } from "@/utils/tailwind";

import { StickyCta } from "./StickyCta";
import type { Cta, Palette } from "./types";

/** Sets a page's colours and headline font for everything inside it. */
export function Shell({
  palette,
  cta,
  children,
}: Readonly<{ palette: Palette; cta: Cta; children: ReactNode }>) {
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
        "w-full overflow-x-clip bg-white text-zinc-950",
      )}
    >
      {children}
      <StickyCta cta={cta} />
    </div>
  );
}

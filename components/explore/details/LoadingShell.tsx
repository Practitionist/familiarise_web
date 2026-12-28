import type { CSSProperties, ReactNode } from "react";

import type { Palette } from "@/components/marketing/types";

/**
 * `Shell` for a `loading.tsx`: the page's colours without its font or its client parts.
 * Next renders a loading file's own styles and scripts before its content and scrolls to the first of them,
 * so with either one the page opens at the last page's scroll position and jumps up on the next address change.
 */
export function LoadingShell({
  palette,
  children,
}: Readonly<{ palette: Palette; children: ReactNode }>) {
  const style = {
    "--page-deep": palette.deep,
    "--page-soft": palette.soft,
    "--page-line": palette.line,
  } as CSSProperties;
  return (
    <main style={style} className="w-full overflow-x-clip bg-white">
      {children}
    </main>
  );
}

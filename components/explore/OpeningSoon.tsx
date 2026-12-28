import type { ReactNode } from "react";

import { WarmPanel } from "./WarmPanel";

/** A public catalogue with nothing in it yet. A filtered or failed list shows its own state. */
export function OpeningSoon({
  text,
  level,
  children,
}: Readonly<{ text: string; level?: "h2" | "h3"; children: ReactNode }>) {
  return (
    <WarmPanel level={level} title="Opening soon" text={text}>
      {children}
    </WarmPanel>
  );
}

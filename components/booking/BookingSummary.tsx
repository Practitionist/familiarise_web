import type { ReactNode } from "react";
import { cn } from "@/utils/tailwind";

/** The review step's card: what is being bought, its price, and the details passed as children. */
export function BookingSummary({
  title,
  price,
  unit,
  children,
  className,
}: Readonly<{
  title: string;
  price: string;
  unit?: string;
  children: ReactNode;
  className?: string;
}>) {
  return (
    <section
      aria-label="Booking summary"
      className={cn(
        "rounded-2xl border border-border bg-muted/50 p-5 text-foreground sm:p-6",
        className,
      )}
    >
      <p className="mb-3 text-[11px] font-semibold uppercase tracking-widest text-muted-foreground">
        Your selection
      </p>
      <h3 className="break-words text-xl font-semibold tracking-tight text-foreground">
        {title}
      </h3>
      <div className="my-5 flex flex-wrap items-baseline gap-2">
        <span className="break-all text-3xl font-semibold tracking-tight tabular-nums text-foreground">
          {price}
        </span>
        {unit && <span className="text-sm text-muted-foreground">{unit}</span>}
      </div>
      <div className="space-y-3 border-t border-border pt-4 text-sm leading-relaxed text-muted-foreground">
        {children}
      </div>
    </section>
  );
}

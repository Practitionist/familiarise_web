/** Six months of one figure: one hue, every bar labelled, this month picked out. */
import { cn } from "@/utils/tailwind";

const BAR_PX = 88;

const month = new Intl.DateTimeFormat("en-IN", {
  month: "short",
  timeZone: "UTC",
});

/** `2027-01` as "Jan". */
export const monthName = (key: string) => month.format(new Date(`${key}-01`));

export function MonthBars({
  label,
  points,
  short = String,
  full = short,
}: Readonly<{
  /** What the bars count, for someone who can't see them. */
  label: string;
  points: { month: string; value: number }[];
  /** The figure above a bar, which has little room. */
  short?: (value: number) => string;
  full?: (value: number) => string;
}>) {
  const max = Math.max(1, ...points.map((p) => p.value));
  return (
    <div
      role="img"
      aria-label={`${label}: ${points.map((p) => `${monthName(p.month)} ${full(p.value)}`).join(", ")}`}
      className="flex items-end gap-2 sm:gap-4"
    >
      {points.map((p, i) => (
        <div key={p.month} className="min-w-0 flex-1 text-center" aria-hidden>
          <span className="block text-[11px] tabular-nums text-muted-foreground">
            {short(p.value)}
          </span>
          <span
            className={cn(
              "mx-auto mt-1 block w-full max-w-14 rounded-t",
              i === points.length - 1 ? "bg-foreground" : "bg-foreground/30",
            )}
            style={{
              height: p.value ? Math.max(3, (p.value / max) * BAR_PX) : 1,
            }}
          />
          <span className="mt-1 block text-xs">{monthName(p.month)}</span>
        </div>
      ))}
    </div>
  );
}

import { cn } from "@/utils/tailwind";

/** How much of an allowance is used; no bar where there is no limit. */
export function UsageMeter({
  used,
  total,
  label,
}: Readonly<{ used: number; total: number | null; label: string }>) {
  // Only null is "no limit"; a zero allowance is full once anything uses it.
  let percent: number | null = null;
  if (total === 0) percent = used > 0 ? 100 : 0;
  else if (total !== null) {
    percent = Math.min(100, Math.round((used / total) * 100));
  }
  const near = percent !== null && percent >= 80;
  return (
    <span className="block w-full sm:w-44">
      <span className="flex justify-between gap-2 text-xs">
        <span>{label}</span>
        {percent !== null && (
          <span
            className={cn(
              "tabular-nums",
              near ? "font-semibold text-amber-800" : "text-muted-foreground",
            )}
          >
            {percent}%
          </span>
        )}
      </span>
      {percent === null ? (
        <span className="mt-1 block text-xs text-muted-foreground">
          No limit
        </span>
      ) : (
        <span
          aria-hidden
          className="mt-1.5 block h-1.5 overflow-hidden rounded-full bg-muted"
        >
          <span
            className={cn(
              "block h-full rounded-full",
              near ? "bg-amber-500" : "bg-foreground",
            )}
            style={{ width: `${percent}%` }}
          />
        </span>
      )}
    </span>
  );
}

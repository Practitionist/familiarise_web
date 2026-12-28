import Link from "next/link";

/** One figure of a Home's side column, as a row that opens where it comes from. */
export function Figure({
  label,
  value,
  hint,
  href,
}: Readonly<{ label: string; value: string; hint: string; href: string }>) {
  return (
    <li>
      <Link
        href={href}
        className="flex min-h-[60px] items-center justify-between gap-3 px-4 py-2.5 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-5"
      >
        <span className="min-w-0">
          <span className="block text-sm">{label}</span>
          <span className="block text-xs text-muted-foreground">{hint}</span>
        </span>
        <span className="shrink-0 text-xl font-semibold tabular-nums">
          {value}
        </span>
      </Link>
    </li>
  );
}

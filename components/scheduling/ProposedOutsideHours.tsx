import { cn } from "@/utils/tailwind";

/** The line above a calendar for proposed times its open hours do not hold; nothing when there are none. */
export function ProposedOutsideHours({
  note,
  className,
}: Readonly<{ note: string | null; className?: string }>) {
  if (!note) return null;
  return (
    <p
      data-testid="proposed-outside-hours"
      className={cn(
        "rounded-md border border-dashed border-border px-3 py-2 text-xs text-muted-foreground",
        className,
      )}
    >
      {note}
    </p>
  );
}

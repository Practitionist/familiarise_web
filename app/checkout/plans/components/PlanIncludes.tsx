/** The plan's "Includes" lines, attributed to the expert who set them; an empty list renders nothing. */
export function PlanIncludes({
  lines,
}: Readonly<{ lines: readonly string[] }>) {
  if (lines.length === 0) return null;
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="flex flex-col text-muted-foreground">
        <span>Includes</span>
        <span className="text-xs">As stated by the expert</span>
      </div>
      <ul className="min-w-0 break-words text-right">
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </div>
  );
}

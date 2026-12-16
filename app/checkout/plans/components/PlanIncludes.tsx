/** The plan's "Includes" lines, attributed to the expert who set them; an empty list renders nothing. */
export function PlanIncludes({
  lines,
}: Readonly<{ lines: readonly string[] }>) {
  if (lines.length === 0) return null;
  return (
    <div className="flex items-center justify-between">
      <div className="flex flex-col">
        <span className="font-semibold">Includes</span>
        <span className="text-xs text-muted-foreground">
          As stated by the expert
        </span>
      </div>
      <div className="font-semibold">
        <ul className="list-disc">
          {lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </div>
    </div>
  );
}
